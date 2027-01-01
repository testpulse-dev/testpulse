import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { analyzeDirectory } from '../../src/analyzer.js'
import { parseJava } from '../../src/parsers/java-model.js'
import { buildJavaIndex } from '../../src/parsers/java-project.js'
import { extractRestAssuredEndpoints } from '../../src/parsers/rest-assured.js'
import { parseCucumberJava } from '../../src/parsers/cucumber-java.js'
import { parseFeature } from '../../src/parsers/karate.js'
import { buildKarateContext } from '../../src/parsers/karate-project.js'

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-jk-v061-'))
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel)
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, body, 'utf-8')
    }
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── Requirement 1: java-project.ts ──────────────────────────────────────────

test('java-project: arbitrary throw new does not suppress selenium-no-assertion globally, while AssertionError and class-scoped edges propagate', async () => {
  await withTempProject({
    'Util.java': `
public class Util {
  public String get(String key) {
    if (key == null) throw new IllegalArgumentException("key required");
    return key;
  }
}`,
    'OtherPage.java': `
import org.openqa.selenium.WebDriver;
public class OtherPage {
  WebDriver driver;
  public String get() { return driver.getTitle(); }
  public void verify() { driver.getTitle(); }
}`,
    'LoginPage.java': `
import org.openqa.selenium.WebDriver;
import static org.junit.jupiter.api.Assertions.assertEquals;
public class LoginPage {
  WebDriver driver;
  public void verify() { checkTitle(); }
  private void checkTitle() { assertEquals("Home", driver.getTitle()); }
  public void hardFail() { throw new AssertionError("boom"); }
  public void callHardFail() { hardFail(); }
}`,
    'LoginTest.java': `
import org.junit.jupiter.api.Test;
import org.openqa.selenium.WebDriver;
public class LoginTest {
  WebDriver driver;
  Util util;
  LoginPage loginPage;
  OtherPage otherPage;

  @Test
  public void usesUtilGet() {
    util.get("a");
  }

  @Test
  public void usesOtherVerify() {
    otherPage.verify();
  }

  @Test
  public void usesLoginVerify() {
    loginPage.verify();
  }

  @Test
  public void usesAssertionErrorHelper() {
    loginPage.callHardFail();
  }
}`
  }, async (dir) => {
    const paths = ['Util.java', 'OtherPage.java', 'LoginPage.java', 'LoginTest.java'].map(f => path.join(dir, f))
    const idx = await buildJavaIndex(paths)

    assert.equal(idx.asserts('Util', 'get'), 'no', 'IllegalArgumentException must not count as an assertion')
    assert.equal(idx.asserts('OtherPage', 'get'), 'no')
    assert.equal(idx.asserts('OtherPage', 'verify'), 'no', 'LoginPage.verify() must not bleed into OtherPage.verify()')
    assert.equal(idx.asserts('LoginPage', 'verify'), 'yes')
    assert.equal(idx.asserts('LoginPage', 'hardFail'), 'yes', 'throw new AssertionError must count as an assertion')
    assert.equal(idx.asserts('LoginPage', 'callHardFail'), 'yes', 'AssertionError must propagate along (className, methodName)')
    assert.equal(idx.asserts(null, 'verify'), 'unknown', 'conflicting definitions across classes must not resolve globally')
    assert.equal(idx.asserts(null, 'get'), 'no', 'unanimous non-asserting definitions stay no')
    assert.equal(idx.asserts('WebDriver', 'get'), 'unknown', 'unknown receiver class must not fall back to another class')

    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const loginRes = out.results.find(r => r.file.endsWith('LoginTest.java'))!
    const noAssertMsgs = loginRes.issues
      .filter(i => i.rule === 'selenium-no-assertion')
      .map(i => i.message)
    assert.equal(noAssertMsgs.length, 2, `expected 2 selenium-no-assertion issues, got: ${JSON.stringify(noAssertMsgs)}`)
    assert.ok(noAssertMsgs.some(m => m.includes('usesUtilGet')))
    assert.ok(noAssertMsgs.some(m => m.includes('usesOtherVerify')))
  })
})

// ── Requirement 2: java-model.ts ────────────────────────────────────────────

test('java-model: balanced scanner handles param annotations with parens, spaces in generics, and method type params', () => {
  const src = `
import org.junit.jupiter.params.ParameterizedTest;
import java.util.Map;
import java.util.List;

public class GenericAndParamTest {
  @ParameterizedTest
  @CsvSource({"1,a", "2,b"})
  public void checksParam(@Param("id") String id, @ConvertWith(MyConverter.class) LocalDate date) {
    assertEquals("1", id);
  }

  public Map<String, Object> loadPayload(String id) {
    return Map.of("id", id);
  }

  @Override
  protected <T> T helper(List<Map<String, Object>> items) {
    return null;
  }

  static <K, V extends Comparable<V>> Map<K, List<V>> indexBy(List<V> values) {
    if (values.size() < 2) {
      return Map.of();
    }
    return Map.of();
  }
}`
  const parsed = parseJava(src)
  assert.deepEqual(parsed.methods.map(m => m.name), ['checksParam', 'helper'])
  assert.deepEqual(parsed.methods[0].annotations, ['ParameterizedTest', 'CsvSource'])
  assert.ok(parsed.methods[0].body.includes('assertEquals'))

  assert.deepEqual(
    parsed.allMethods.map(m => m.name),
    ['checksParam', 'loadPayload', 'helper', 'indexBy']
  )
})

// ── Requirement 3: rest-assured.ts ──────────────────────────────────────────

test('rest-assured: extracts calls in try/finally/if/for, supports static-imported verbs, and scopes basePath per statement/RequestSpec', () => {
  const src = `
import io.restassured.specification.RequestSpecification;
import org.junit.jupiter.api.Test;
import static io.restassured.RestAssured.given;
import static io.restassured.RestAssured.get;
import static io.restassured.RestAssured.delete;

public class OrdersControlFlowTest {
  @Test
  void callsInsideControlFlow() {
    try {
      given()
        .header("Authorization", "Bearer tok")
      .when()
        .get("/try-orders")
      .then()
        .statusCode(200);
      given().header("X-Req", "1").get("/try-direct").then().statusCode(200);
    } finally {
      given().when().delete("/finally-orders/42").then().statusCode(204);
    }

    if (true) {
      given().when().post("/if-orders").then().statusCode(201);
    }

    for (int i = 0; i < 2; i++) {
      given().when().put("/for-orders/" + i).then().statusCode(200);
    }
  }

  @Test
  void staticImportedVerbs() {
    get("/users").then().statusCode(200);
    delete("/users/9").then().statusCode(204);
  }

  @Test
  void basePathDoesNotBleed() {
    RequestSpecification v2Spec = given().basePath("/v2");
    given().basePath("/v3").when().get("/scoped").then().statusCode(200);
    given().when().get("/plain").then().statusCode(200);
    given().spec(v2Spec).when().get("/via-spec").then().statusCode(200);
  }
}`
  const eps = extractRestAssuredEndpoints(src, 'OrdersControlFlowTest.java')
  assert.deepEqual(
    eps.map(e => `${e.verb} ${e.path} ${e.status}`),
    [
      'GET /try-orders 200',
      'GET /try-direct 200',
      'DELETE /finally-orders/42 204',
      'POST /if-orders 201',
      'PUT /for-orders/:id 200',
      'GET /users 200',
      'DELETE /users/9 204',
      'GET /v3/scoped 200',
      'GET /plain 200',
      'GET /v2/via-spec 200'
    ]
  )
})

// ── Requirement 4: cucumber-java.ts ─────────────────────────────────────────

test('cucumber-java: reports all sleeps (including L suffix, constants, and shared helper namespaces) and all prints in one step', () => {
  const src = `
import io.cucumber.java.en.When;
public class MultiSteps {
  private static final long WAIT_MS = 500L;

  @When("I wait and log")
  public void waitAndLog() throws Exception {
    Thread.sleep(1000L);
    Thread.sleep(WAIT_MS);
    commons.delay(250);
    System.out.println("first");
    System.err.print("second");
  }
}`
  const issues = parseCucumberJava(src, 'MultiSteps.java')
  const sleeps = issues.filter(i => i.rule === 'cucumber-java-explicit-sleep')
  const prints = issues.filter(i => i.rule === 'cucumber-java-print-in-step')

  assert.deepEqual(sleeps.map(i => i.line), [8, 9, 10])
  assert.match(sleeps[0].message, /Thread\.sleep\(1000L\)/)
  assert.match(sleeps[1].message, /Thread\.sleep\(WAIT_MS\)/)
  assert.match(sleeps[2].message, /commons\.delay\(250\)/)
  assert.deepEqual(prints.map(i => i.line), [11, 12])
})

// ── Requirement 5: karate.ts & karate-project.ts ────────────────────────────

test('karate: retains backgroundSteps and clears pending tags before Background', () => {
  const feat = parseFeature(`
Feature: Orders API
  @ignore
  Background:
    * url 'http://localhost:8080/api/v1'
    * def token = 'abc'

  Scenario: list orders
    Given path 'orders'
    When method get
    Then status 200
`)
  assert.equal(feat.backgroundSteps.length, 2)
  assert.equal(feat.backgroundSteps[0].text, "url 'http://localhost:8080/api/v1'")
  assert.equal(feat.scenarios.length, 1)
  assert.deepEqual(feat.scenarios[0].tags, [], 'tag above Background must not leak onto next Scenario')
})

test('karate-project: inherits Background url, appends consecutive path steps, strips host:port before :id, keeps 1-step calls, traverses diamond helpers, and skips >2MB helpers', async () => {
  await withTempProject({
    'orders.feature': `
Feature: Orders
  @ignore
  Background:
    Given url 'http://localhost:8080/api/v1'

  Scenario: fetch order by appended path
    And path 'orders'
    And path orderId
    When method get
    Then status 200

  Scenario: direct url with host port and numeric id
    Given url 'http://localhost:8080/invoices/42'
    When method delete
    Then status 204
`,
    'caller.feature': `
Feature: Single-step caller
  Scenario: delegates to helper
    * call read('branch-a.feature')
    * call read('branch-b.feature')
`,
    'one-step.feature': `
Feature: One-step only
  Scenario: only delegates
    * call read('leaf.feature')
`,
    'branch-a.feature': `
Feature: Branch A
  Scenario: a
    Given url 'http://localhost:8080'
    And path 'a'
    When method get
    Then status 200
    * call read('mid-1.feature')
`,
    'mid-1.feature': `
Feature: Mid 1
  Scenario: m1
    * call read('mid-2.feature')
`,
    'mid-2.feature': `
Feature: Mid 2
  Scenario: m2
    * call read('shared.feature')
`,
    'branch-b.feature': `
Feature: Branch B
  Scenario: b
    Given url 'http://localhost:8080'
    And path 'b'
    When method get
    Then status 200
    * call read('shared.feature')
`,
    'shared.feature': `
Feature: Shared
  Scenario: shared endpoint
    Given url 'http://localhost:8080'
    And path 'shared'
    When method post
    Then status 201
    * call read('leaf.feature')
`,
    'leaf.feature': `
Feature: Leaf
  Scenario: leaf endpoint
    Given url 'http://localhost:8080'
    And path 'leaf'
    When method get
    Then status 200
`,
    'huge.feature': `Feature: Huge\n  Scenario: big\n    Given url 'http://localhost:8080'\n    And path 'huge'\n    When method get\n    Then status 200\n# ${'x'.repeat(2 * 1024 * 1024 + 100)}\n`
  }, async (dir) => {
    const files = [
      'orders.feature',
      'caller.feature',
      'one-step.feature',
      'branch-a.feature',
      'mid-1.feature',
      'mid-2.feature',
      'branch-b.feature',
      'shared.feature',
      'leaf.feature',
      'huge.feature'
    ].map(f => path.join(dir, f))

    const ctx = await buildKarateContext(files)
    const eps = ctx.collectAllEndpoints()
    const byScenario = (name: string) => eps.filter(e => e.scenarioName === name).map(e => `${e.verb} ${e.endpoint}`)

    assert.deepEqual(byScenario('fetch order by appended path'), ['GET /api/v1/orders/:id'])
    assert.deepEqual(byScenario('direct url with host port and numeric id'), ['DELETE /invoices/:id'])
    assert.deepEqual(byScenario('only delegates'), ['GET /leaf'])
    assert.deepEqual(byScenario('a').sort(), ['GET /a', 'GET /leaf', 'POST /shared'])
    assert.deepEqual(byScenario('b').sort(), ['GET /b', 'GET /leaf', 'POST /shared'])
    assert.deepEqual(byScenario('delegates to helper').sort(), ['GET /a', 'GET /b', 'GET /leaf', 'POST /shared'])
    assert.deepEqual(byScenario('big'), [], 'helper feature > 2 MB must be skipped')
  })
})

// ── Fix Round 1 regressions ─────────────────────────────────────────────────

test('rest-assured (R1): static-imported verb inside string literal is ignored', () => {
  const src = `
import org.junit.jupiter.api.Test;
import static io.restassured.RestAssured.get;

public class StringTrapTest {
  @Test
  void ignoresVerbInsideString() {
    String msg = """
      get("/fake")
      """;
    assertEquals("ok", msg);
  }

  @Test
  void stillExtractsRealStaticCall() {
    get("/real").then().statusCode(200);
  }
}`
  const eps = extractRestAssuredEndpoints(src, 'StringTrapTest.java')
  assert.deepEqual(eps.map(e => `${e.verb} ${e.path} ${e.status}`), ['GET /real 200'])
})

test('selenium-java (R1): unqualified same-class asserting helper satisfies selenium-no-assertion even when another class conflicts', async () => {
  await withTempProject({
    'OtherClass.java': `
import org.openqa.selenium.WebDriver;
public class OtherClass {
  WebDriver driver;
  public void verify() { driver.getTitle(); }
}`,
    'LoginTest.java': `
import org.junit.jupiter.api.Test;
import org.openqa.selenium.WebDriver;
import static org.junit.jupiter.api.Assertions.assertEquals;
public class LoginTest {
  WebDriver driver;
  private void verify() { assertEquals("Home", driver.getTitle()); }

  @Test
  public void usesOwnVerify() {
    verify();
  }
}`
  }, async (dir) => {
    const out = await analyzeDirectory(dir, { skipIgnores: true })
    const loginRes = out.results.find(r => r.file.endsWith('LoginTest.java'))!
    const noAsserts = loginRes.issues.filter(i => i.rule === 'selenium-no-assertion')
    assert.deepEqual(noAsserts, [], `same-class verify() must satisfy selenium-no-assertion, got: ${JSON.stringify(noAsserts)}`)
  })
})

test('java-model (R1): repeated unclosed @a( stays linear (< 250ms on 50k chars)', () => {
  const hostile = 'class H {\n' + '@a('.repeat(16_700) + '\n}'
  const t0 = performance.now()
  parseJava(hostile)
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 250, `parseJava took ${elapsed.toFixed(1)}ms on repeated unclosed @a(`)
})

test('karate-project (R1): root path "/" is preserved and dense diamond DAG stays fast', async () => {
  await withTempProject({
    'root.feature': `
Feature: Root
  Scenario: root endpoint
    Given url 'http://localhost:8080'
    And path '/'
    When method get
    Then status 200
`,
    'd0.feature': `Feature: D0\n  Scenario: s0\n    * call read('d1a.feature')\n    * call read('d1b.feature')\n`,
    'd1a.feature': `Feature: D1a\n  Scenario: s1a\n    * call read('d2a.feature')\n    * call read('d2b.feature')\n`,
    'd1b.feature': `Feature: D1b\n  Scenario: s1b\n    * call read('d2a.feature')\n    * call read('d2b.feature')\n`,
    'd2a.feature': `Feature: D2a\n  Scenario: s2a\n    * call read('d3.feature')\n`,
    'd2b.feature': `Feature: D2b\n  Scenario: s2b\n    * call read('d3.feature')\n`,
    'd3.feature': `Feature: D3\n  Scenario: s3\n    Given url 'http://localhost:8080'\n    And path 'ok'\n    When method get\n    Then status 200\n`
  }, async (dir) => {
    const files = ['root.feature', 'd0.feature', 'd1a.feature', 'd1b.feature', 'd2a.feature', 'd2b.feature', 'd3.feature']
      .map(f => path.join(dir, f))
    const ctx = await buildKarateContext(files)
    const eps = ctx.collectAllEndpoints()
    assert.deepEqual(
      eps.filter(e => e.scenarioName === 'root endpoint').map(e => `${e.verb} ${e.endpoint}`),
      ['GET /']
    )
    assert.deepEqual(
      eps.filter(e => e.scenarioName === 's0').map(e => `${e.verb} ${e.endpoint}`),
      ['GET /ok']
    )
  })
})

test('F5: analyzeDirectory respects fileFilter for Karate endpoints', async () => {
  await withTempProject({
    'a.feature': `
Feature: A
  Scenario: get a
    Given url 'https://api.example.com'
    And path 'alpha'
    When method get
    Then status 200
`,
    'b.feature': `
Feature: B
  Scenario: get b
    Given url 'https://api.example.com'
    And path 'beta'
    When method get
    Then status 200
`
  }, async (dir) => {
    const fileA = path.resolve(dir, 'a.feature')
    const out = await analyzeDirectory(dir, {
      skipIgnores: true,
      fileFilter: f => path.resolve(f) === fileA
    })
    assert.deepEqual(
      out.endpoints.map(e => e.path),
      ['/alpha'],
      `expected only /alpha from fileFilter, got ${JSON.stringify(out.endpoints)}`
    )
  })
})

// ── Wave B (v0.6.1 hardening): P0 #3, P0 #4 (REST Assured), P1 Karate/Cucumber ─

test('Wave B P0 #3: Karate @ignore above Examples does not leak onto next Scenario', () => {
  const feat = parseFeature(`
Feature: Outline tags
  Scenario Outline: outline case
    Given url 'https://api.example.com'
    And path 'items', '<id>'
    When method get
    Then status 200

    @ignore
    Examples:
      | id |
      | 1  |

  Scenario: active check
    Given url 'https://api.example.com'
    And path 'active'
    When method get
    Then status 200
`)
  assert.equal(feat.scenarios.length, 2)
  assert.deepEqual(feat.scenarios[1].name, 'active check')
  assert.deepEqual(feat.scenarios[1].tags, [], '@ignore above Examples must not leak onto next Scenario')
})

test('Wave B P0 #4: REST Assured ignores negated statusCode(not(...)) and uses normalizeHomogeneousStatusSet', () => {
  const src = `
import org.junit.jupiter.api.Test;
import static io.restassured.RestAssured.given;
import static org.hamcrest.Matchers.*;

public class StatusMatchersTest {
  @Test
  void negatedStatusIgnored() {
    given().when().get("/negated").then().statusCode(not(401));
    given().when().get("/is-not").then().statusCode(is(not(401)));
  }

  @Test
  void mixedAndHomogeneousSets() {
    given().when().get("/mixed").then().statusCode(anyOf(is(401), is(500)));
    given().when().get("/bola").then().statusCode(anyOf(is(404), is(403)));
    given().when().get("/single-422").then().statusCode(422);
    given().when().get("/single-500").then().statusCode(500);
  }
}`
  const eps = extractRestAssuredEndpoints(src, 'StatusMatchersTest.java')
  assert.deepEqual(
    eps.map(e => [e.path, e.status, e.kinds]),
    [
      ['/negated', null, ['happy']],
      ['/is-not', null, ['happy']],
      ['/mixed', null, ['happy']],
      ['/bola', 403, ['cross-user']],
      ['/single-422', 422, ['invalid-input']],
      ['/single-500', 500, []],
    ]
  )
})

test('Wave B P1: Karate callonce resolves helpers and activates Background directives; REST Assured matches @And/@But steps', async () => {
  await withTempProject({
    'auth.feature': `
Feature: Auth helper
  Scenario: login
    * def token = 'tok'
    * header Authorization = 'Bearer tok'
`,
    'helper.feature': `
Feature: Shared helper
  Scenario: shared get
    Given url 'https://api.example.com'
    And path 'shared'
    When method get
    Then status 200
`,
    'main.feature': `
Feature: Main callonce
  Background:
    * url 'https://api.example.com'
    * callonce read('classpath:auth.feature')

  Scenario: calls once
    * callonce read('helper.feature')
`,
    'StepDefs.java': `
import io.cucumber.java.en.And;
import io.cucumber.java.en.But;
import static io.restassured.RestAssured.given;

public class StepDefs {
  @And("I fetch profile")
  public void fetchProfile() {
    given().when().get("/profile").then().statusCode(200);
  }

  @But("I cannot delete admin")
  public void cannotDeleteAdmin() {
    given().when().delete("/admin").then().statusCode(403);
  }
}`
  }, async (dir) => {
    const ctx = await buildKarateContext([
      path.join(dir, 'auth.feature'),
      path.join(dir, 'helper.feature'),
      path.join(dir, 'main.feature'),
    ])
    const eps = ctx.collectAllEndpoints()
    assert.deepEqual(
      eps.filter(e => e.scenarioName === 'calls once').map(e => `${e.verb} ${e.endpoint}`),
      ['GET /shared']
    )

    const javaSrc = await readFile(path.join(dir, 'StepDefs.java'), 'utf-8')
    const raEps = extractRestAssuredEndpoints(javaSrc, 'StepDefs.java')
    assert.deepEqual(
      raEps.map(e => [e.verb, e.path, e.status]),
      [
        ['GET', '/profile', 200],
        ['DELETE', '/admin', 403],
      ]
    )
  })
})
