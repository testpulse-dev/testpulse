import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isJavaMethodDisabled, parseJava } from '../../src/parsers/java-model.js'
import { parseSeleniumJava } from '../../src/parsers/selenium-java.js'
import { parseCucumberJava } from '../../src/parsers/cucumber-java.js'
import { extractRestAssuredEndpoints } from '../../src/parsers/rest-assured.js'
import { isIgnored, parseFeature, parseKarate } from '../../src/parsers/karate.js'
import { buildKarateContext } from '../../src/parsers/karate-project.js'
import { countTests } from '../../src/test-count.js'

async function withTempProject(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tp-v062-jk-'))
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

// ── 1. java-model: Unicode identifiers (LF & CRLF) ──────────────────────────

test('java-model: supports Unicode Java identifiers across Selenium, Cucumber Java, REST Assured, and test-count (with CRLF)', () => {
  const src = [
    'import org.junit.jupiter.api.Test;',
    'import io.cucumber.java.en.Then;',
    'import org.openqa.selenium.WebDriver;',
    'import static io.restassured.RestAssured.given;',
    '',
    'public class LogowanieŻTest {',
    '  WebDriver driver;',
    '',
    '  @Test',
    '  public void sprawdźLogowanie() {',
    '    driver.get("https://shop.test/login");',
    '  }',
    '',
    '  @Test',
    '  public void prüfeAnmeldung() {',
    '    given().when().get("/konto").then().statusCode(200);',
    '  }',
    '',
    '  @Then("użytkownik widzi panel")',
    '  public void użytkownikWidziPanel() {',
    '  }',
    '}'
  ].join('\r\n')

  const parsed = parseJava(src)
  assert.equal(parsed.className, 'LogowanieŻTest')
  assert.deepEqual(
    parsed.methods.map(m => m.name),
    ['sprawdźLogowanie', 'prüfeAnmeldung', 'użytkownikWidziPanel']
  )
  assert.deepEqual(
    parsed.allMethods.map(m => m.name),
    ['sprawdźLogowanie', 'prüfeAnmeldung', 'użytkownikWidziPanel']
  )

  const selIssues = parseSeleniumJava(src, 'LogowanieŻTest.java', undefined, parsed)
  assert.ok(
    selIssues.some(i => i.rule === 'selenium-no-assertion' && i.message.includes('sprawdźLogowanie')),
    `expected selenium-no-assertion for sprawdźLogowanie, got: ${JSON.stringify(selIssues)}`
  )

  const cucIssues = parseCucumberJava(src, 'LogowanieŻTest.java', parsed)
  assert.equal(cucIssues.filter(i => i.rule === 'cucumber-java-empty-step-body').length, 1)

  const eps = extractRestAssuredEndpoints(src, 'LogowanieŻTest.java', parsed)
  assert.deepEqual(
    eps.map(e => `${e.verb} ${e.path} ${e.status} ${e.scenarioName}`),
    ['GET /konto 200 prüfeAnmeldung']
  )

  assert.equal(countTests('selenium-java', src, { javaFile: parsed }), 2)
  assert.equal(countTests('rest-assured', src, { javaFile: parsed }), 2)
})

// ── 2. java-model: class-level @Disabled / @Ignore / @Test(enabled = false) ─

test('java-model: tracks class-level and nested @Disabled/@Ignore/@Test(enabled = false) without polluting sibling classes', () => {
  const src = `
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;

@Disabled("legacy suite")
public class LegacyOrdersTest {
  @Test
  void rejectsUnauth() {
    doWork();
  }
}

@org.junit.Ignore
class IgnoredOrdersTest {
  @Test
  void ignoredMethod() {
    doWork();
  }
}

@Test(enabled = false)
public final class DisabledTestNgClass extends BaseSpec implements Runnable {
  @Test
  public void testNgDisabledMethod() {
    doWork();
  }
}

@DisplayName("@Disabled enabled = false")
class ActiveOuterTest {
  @Test
  void activeBefore() {
    doWork();
  }

  @Disabled
  @Nested
  class DisabledInner {
    @Test
    void innerSkipped() {
      doWork();
    }

    @Nested
    class DeepInner {
      @Test
      void deepSkipped() {
        doWork();
      }
    }
  }

  @Test
  void activeAfter() {
    doWork();
  }
}
`
  const parsed = parseJava(src)
  const byName = new Map(parsed.methods.map(m => [m.name, m]))

  assert.equal(byName.get('rejectsUnauth')?.classDisabled, true)
  assert.equal(isJavaMethodDisabled(byName.get('rejectsUnauth')!), true)

  assert.equal(byName.get('ignoredMethod')?.classDisabled, true)
  assert.equal(isJavaMethodDisabled(byName.get('ignoredMethod')!), true)

  assert.equal(byName.get('testNgDisabledMethod')?.classDisabled, true)
  assert.equal(isJavaMethodDisabled(byName.get('testNgDisabledMethod')!), true)

  assert.equal(isJavaMethodDisabled(byName.get('innerSkipped')!), true)
  assert.equal(isJavaMethodDisabled(byName.get('deepSkipped')!), true)

  assert.equal(isJavaMethodDisabled(byName.get('activeBefore')!), false)
  assert.equal(isJavaMethodDisabled(byName.get('activeAfter')!), false)
})

// ── 3. java-model: Java text blocks """...""" with \" and \\ escapes ────────

test('java-model: handles backslash escapes inside Java text blocks without prematurely closing (LF & CRLF)', () => {
  const src = [
    'import org.junit.jupiter.api.Test;',
    'class TextBlockTest {',
    '  @Test',
    '  public void escapedQuotesInTextBlock() {',
    '    String s = """',
    '      {"note": \\"\\"\\" }',
    '      """;',
    '    String trailingBackslash = """',
    '      path \\\\""";',
    '    String escapedBeforeClose = """',
    '      quoted \\"""";',
    '    assertEquals("ok", s);',
    '  }',
    '',
    '  @Test',
    '  public void followingMethodStillParsed() {',
    '    assertTrue(check());',
    '  }',
    '}'
  ].join('\r\n')

  const parsed = parseJava(src)
  assert.deepEqual(
    parsed.methods.map(m => m.name),
    ['escapedQuotesInTextBlock', 'followingMethodStillParsed']
  )
  assert.ok(
    parsed.methods[0].body.includes('assertEquals'),
    `expected assertEquals in method body, got: ${parsed.methods[0].body}`
  )
  assert.ok(
    parsed.methods[0].rawBody?.includes('{\\"note\\":') || parsed.methods[0].rawBody?.includes('{"note":'),
    'rawBody should preserve text block contents'
  )
  assert.ok(parsed.methods[1].body.includes('assertTrue'))
  assert.equal(parsed.masked.length, src.length)
  assert.equal(parsed.noComments.length, src.length)
})

// ── 4. java-model: interleaved annotations & modifiers ──────────────────────

test('java-model: interleaved annotations and modifiers emit one JavaMethod with combined annotations', () => {
  const src = `
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import org.openqa.selenium.WebDriver;
import static io.restassured.RestAssured.given;

public class InterleavedTest {
  WebDriver driver;

  @Disabled
  public
  @Test
  void skippedButFound() {
    driver.get("https://shop.test");
    given().when().get("/interleaved-1").then().statusCode(200);
  }

  @Test public final @Disabled void reversedInterleaved() {
    driver.get("https://shop.test");
    given().when().get("/interleaved-2").then().statusCode(200);
  }

  public @Disabled static @Test void modifierBeforeAndBetween() {
    driver.get("https://shop.test");
    given().when().get("/interleaved-3").then().statusCode(200);
  }
}
`
  const parsed = parseJava(src)
  assert.deepEqual(
    parsed.methods.map(m => m.name),
    ['skippedButFound', 'reversedInterleaved', 'modifierBeforeAndBetween']
  )
  for (const m of parsed.methods) {
    assert.ok(m.annotations.includes('Disabled'), `${m.name} missing Disabled: ${m.annotations}`)
    assert.ok(m.annotations.includes('Test'), `${m.name} missing Test: ${m.annotations}`)
    assert.equal(isJavaMethodDisabled(m), true, `${m.name} must be disabled`)
  }
  assert.deepEqual(parseSeleniumJava(src, 'InterleavedTest.java', undefined, parsed), [])
  assert.deepEqual(extractRestAssuredEndpoints(src, 'InterleavedTest.java', parsed), [])
  assert.equal(countTests('selenium-java', src, { javaFile: parsed }), 0)
  assert.equal(countTests('rest-assured', src, { javaFile: parsed }), 0)
})

// ── 5. selenium-java & test-count: @Disabled class + tautological hardening ─

test('selenium-java & test-count: @Disabled class produces 0 issues and 0 testCount while active sibling still runs', () => {
  const disabledOnly = `
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import org.openqa.selenium.WebDriver;

@Disabled
public class LegacyBrowserTest {
  WebDriver driver;

  @Test
  public void noAssertWithSleepAndTautology() throws Exception {
    driver.get("https://shop.test");
    Thread.sleep(1000);
    assertTrue(true);
  }
}
`
  assert.deepEqual(parseSeleniumJava(disabledOnly, 'LegacyBrowserTest.java'), [])
  assert.equal(countTests('selenium-java', disabledOnly), 0)

  const mixedSiblings = `
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import org.openqa.selenium.WebDriver;

@Disabled
class SkippedBrowserTest {
  WebDriver driver;
  @Test void skipped() throws Exception { driver.get("x"); Thread.sleep(500); }
}

class ActiveBrowserTest {
  WebDriver driver;
  @Test void active() { driver.get("x"); }
}
`
  const issues = parseSeleniumJava(mixedSiblings, 'MixedBrowserTest.java')
  assert.equal(issues.length, 1)
  assert.equal(issues[0].rule, 'selenium-no-assertion')
  assert.match(issues[0].message, /active/)
  assert.equal(countTests('selenium-java', mixedSiblings), 1)
})

test('selenium-java: tautological assertion ignores string literals and catches AssertJ, 3-arg assertEquals, and identical string literals (with CRLF)', () => {
  const src = [
    'import org.junit.jupiter.api.Test;',
    'import org.openqa.selenium.WebDriver;',
    'import static org.assertj.core.api.Assertions.assertThat;',
    'import static org.junit.jupiter.api.Assertions.*;',
    '',
    'public class TautologyTest {',
    '  WebDriver driver;',
    '',
    '  @Test',
    '  public void stringsAndValidAssertionsMustNotFire() {',
    '    String s1 = "never write assertTrue(true)";',
    '    String s2 = "never write assertFalse(false)";',
    '    String s3 = "never write assertEquals(x, x)";',
    '    String s4 = "never write assertEquals(\\"a\\", \\"a\\")";',
    '    String s5 = "never write assertThat(true).isTrue()";',
    '    String block = """',
    '      assertTrue(true);',
    '      assertThat(false).isFalse();',
    '      assertEquals("a", "a");',
    '      """;',
    '    assertEquals("a", "b");',
    '    assertEquals("msg", expected, actual);',
    '    assertEquals(expected, actual, "msg");',
    '    assertThat(driver.isDisplayed()).isTrue();',
    '    assertThat(true).isFalse();',
    '    assertThat(false).isTrue();',
    '  }',
    '',
    '  @Test',
    '  public void realTautologiesFire() {',
    '    assertTrue(true);',
    '    assertFalse(false);',
    '    assertThat(true).isTrue();',
    '    assertThat(false).isFalse();',
    '    assertEquals("must match", x, x);',
    '    assertEquals(x, x, "must match");',
    '    assertEquals("a", "a");',
    '    assertEquals("a\\"b", "a\\"b");',
    '    assertEquals(żółć, żółć);',
    '  }',
    '}'
  ].join('\r\n')

  const issues = parseSeleniumJava(src, 'TautologyTest.java')
    .filter(i => i.rule === 'selenium-tautological-assertion')
  assert.deepEqual(
    issues.map(i => ({ line: i.line, severity: i.severity })),
    [
      { line: 31, severity: 'critical' },
      { line: 32, severity: 'critical' },
      { line: 33, severity: 'critical' },
      { line: 34, severity: 'critical' },
      { line: 35, severity: 'critical' },
      { line: 36, severity: 'critical' },
      { line: 37, severity: 'critical' },
      { line: 38, severity: 'critical' },
      { line: 39, severity: 'critical' }
    ]
  )
})

// ── 6. rest-assured: @Disabled class, text blocks, RequestSpec, Spring HttpStatus, TestNG assertEquals ─

test('rest-assured & test-count: @Disabled/@Ignore/@Test(enabled = false) classes emit 0 endpoints and 0 testCount', () => {
  const src = `
import org.junit.jupiter.api.Disabled;
import org.junit.jupiter.api.Test;
import static io.restassured.RestAssured.given;

@Disabled
public class LegacyApiTest {
  @Test
  void rejectsUnauth() {
    given().when().get("/legacy/orders").then().statusCode(401);
  }
}

@org.junit.Ignore
class IgnoredApiTest {
  @Test
  void ignoredCall() {
    given().when().delete("/legacy/orders/1").then().statusCode(204);
  }
}

@Test(enabled = false)
class DisabledTestNgApiTest {
  @Test
  void disabledCall() {
    given().when().post("/legacy/orders").then().statusCode(201);
  }
}
`
  assert.deepEqual(extractRestAssuredEndpoints(src, 'LegacyApiTest.java'), [])
  assert.equal(countTests('rest-assured', src), 0)
})

test('rest-assured: text block escapes, RequestSpecification direct calls, Spring HttpStatus.value(), and TestNG actual-first assertEquals (with CRLF)', () => {
  const src = [
    'import io.restassured.response.Response;',
    'import io.restassured.specification.RequestSpecification;',
    'import org.junit.jupiter.api.BeforeEach;',
    'import org.junit.jupiter.api.Test;',
    'import org.springframework.http.HttpStatus;',
    'import static io.restassured.RestAssured.given;',
    'import static org.assertj.core.api.Assertions.assertThat;',
    'import static org.testng.Assert.assertEquals;',
    'import static org.testng.Assert.assertNotEquals;',
    '',
    'public class SpringRestAssuredTest {',
    '  private RequestSpecification sharedReq;',
    '',
    '  @BeforeEach',
    '  void setUp() {',
    '    sharedReq = given().basePath("/api/shared");',
    '  }',
    '',
    '  @Test',
    '  void escapedTextBlockBody() {',
    '    given()',
    '      .body("""',
    '        {"note": \\"\\"\\" }',
    '        """)',
    '      .when()',
    '      .post("/notes")',
    '      .then()',
    '      .statusCode(HttpStatus.CREATED.value());',
    '  }',
    '',
    '  @Test',
    '  void requestSpecDirectAndTestNgOrder() {',
    '    RequestSpecification req = given().basePath("/api/v1");',
    '    Response res = req.get("/orders");',
    '    assertEquals(res.getStatusCode(), 401);',
    '    RequestSpecification noArgSpec = given().basePath("/api/v1/ping");',
    '    Response pingRes = noArgSpec.get();',
    '    assertEquals(pingRes.statusCode(), HttpStatus.OK.value());',
    '  }',
    '',
    '  @Test',
    '  void requestSpecChainedAndSharedField() {',
    '    RequestSpecification req = given().basePath("/api/v2");',
    '    Response r1 = req.header("Authorization", "Bearer tok").delete("/orders/7");',
    '    assertEquals(r1.statusCode(), HttpStatus.NO_CONTENT.value(), "must delete");',
    '    Response r2 = sharedReq.get("/health");',
    '    assertEquals(HttpStatus.OK.value(), r2.getStatusCode());',
    '  }',
    '',
    '  @Test',
    '  void springHttpStatusConstantsAndAssertJ() {',
    '    given().when().get("/s-401").then().statusCode(HttpStatus.UNAUTHORIZED.value());',
    '    given().when().get("/s-403").then().statusCode(HttpStatus.FORBIDDEN.value());',
    '    given().when().post("/s-400").then().statusCode(HttpStatus.BAD_REQUEST.value());',
    '    given().when().post("/s-422").then().statusCode(HttpStatus.UNPROCESSABLE_ENTITY.value());',
    '    given().when().post("/s-any").then().statusCode(anyOf(is(HttpStatus.BAD_REQUEST.value()), is(HttpStatus.UNPROCESSABLE_ENTITY.value())));',
    '    Response r404 = given().when().get("/s-404");',
    '    assertThat(r404.getStatusCode()).isEqualTo(HttpStatus.NOT_FOUND.value());',
    '    Response negated = given().when().get("/s-neg");',
    '    assertNotEquals(negated.getStatusCode(), 401);',
    '  }',
    '}'
  ].join('\r\n')

  const eps = extractRestAssuredEndpoints(src, 'SpringRestAssuredTest.java')
  assert.deepEqual(
    eps.map(e => `${e.verb} ${e.path} ${e.status} [${(e.kinds ?? []).join(',')}]`),
    [
      'POST /notes 201 [happy]',
      'GET /api/v1/orders 401 [unauth]',
      'GET /api/v1/ping 200 [happy]',
      'DELETE /api/v2/orders/7 204 [happy]',
      'GET /api/shared/health 200 [happy]',
      'GET /s-401 401 [unauth]',
      'GET /s-403 403 [forbidden]',
      'POST /s-400 400 [invalid-input]',
      'POST /s-422 422 [invalid-input]',
      'POST /s-any 400 [invalid-input]',
      'GET /s-404 404 []',
      'GET /s-neg null [happy]'
    ]
  )
})

// ── 7. karate & karate-project: Gherkin 6+ Rule/Example/Scenario Template & docStrings ─

test('karate: supports Gherkin 6+ Rule, Example, Scenario Template, and Rule-level @ignore scoping (with CRLF)', () => {
  const src = [
    'Feature: Checkout rules',
    '  Background:',
    "    * url 'https://api.example.com'",
    '',
    '  @ignore',
    '  Rule: Legacy checkout',
    '    Example: skipped legacy order',
    "      Given path 'legacy'",
    '      When method get',
    '      Then status 200',
    '',
    '    Scenario Template: skipped template',
    "      Given path 'legacy', '<id>'",
    '      When method get',
    '      Then status 200',
    '',
    '      Examples:',
    '        | id |',
    '        | 1  |',
    '',
    '  Rule: Active checkout',
    '    @smoke',
    '    Example: creates zamówienie',
    "      Given path 'orders'",
    '      When method post',
    '      Then status 201',
    '',
    '    Scenario Template: validates <field>',
    "      Given path 'orders'",
    '      When method post',
    '      Then status 400',
    '',
    '      @ignore',
    '      Examples:',
    '        | field |',
    '        | email |',
    '',
    '    Example: still active after ignored Examples',
    "      Given path 'orders/active'",
    '      When method get',
    '      Then status 200'
  ].join('\r\n')

  const feat = parseFeature(src)
  assert.deepEqual(
    feat.scenarios.map(s => ({ name: s.name, ignored: isIgnored(s, feat), tags: s.tags })),
    [
      { name: 'skipped legacy order', ignored: true, tags: ['@ignore'] },
      { name: 'skipped template', ignored: true, tags: ['@ignore'] },
      { name: 'creates zamówienie', ignored: false, tags: ['@smoke'] },
      { name: 'validates <field>', ignored: false, tags: [] },
      { name: 'still active after ignored Examples', ignored: false, tags: [] }
    ]
  )
  assert.equal(countTests('karate', src, { karateFeature: feat }), 3)
})

test('karate-project: Rule-level @ignore excludes endpoints while active Example and Scenario Template collect endpoints', async () => {
  await withTempProject({
    'rules.feature': [
      'Feature: Rule endpoints',
      '  Background:',
      "    * url 'https://api.example.com'",
      '',
      '  @ignore',
      '  Rule: Legacy',
      '    Example: legacy call',
      "      Given path 'legacy'",
      '      When method get',
      '      Then status 200',
      '',
      '  Rule: Active',
      '    Example: active call',
      "      Given path 'orders'",
      '      When method post',
      '      Then status 201',
      '',
      '    Scenario Template: templated call',
      "      Given path 'orders', '<id>'",
      '      When method delete',
      '      Then status 204',
      '      Examples:',
      '        | id |',
      '        | 1  |'
    ].join('\r\n')
  }, async (dir) => {
    const fp = path.join(dir, 'rules.feature')
    const ctx = await buildKarateContext([fp])
    const eps = ctx.collectAllEndpoints()
    assert.deepEqual(
      eps.map(e => `${e.verb} ${e.endpoint} ${e.status}`),
      ['POST /orders 201', 'DELETE /orders/<id> 204']
    )
  })
})

test('karate: captures multi-line, single-line, and step-inline """ docStrings while preserving comment stripping', () => {
  const src = [
    'Feature: Docstrings',
    '  Scenario: all docstring forms',
    "    Given url 'https://api.example.com/orders'",
    '    # comment between step and docstring',
    '    And request',
    '      """',
    '      { "email": "bad", "note": "#keep-hash" }',
    '      """',
    '    * def inlineObj = """',
    '      { "x": 1 }',
    '      """',
    '    And header X-Note =',
    '      """single-line-doc"""',
    '    When method post',
    '    Then status 400'
  ].join('\r\n')

  const feat = parseFeature(src)
  assert.equal(feat.scenarios.length, 1)
  const steps = feat.scenarios[0].steps
  assert.equal(steps.length, 6)
  assert.equal(steps[1].text, 'request')
  assert.match(steps[1].docString ?? '', /"email": "bad"/)
  assert.match(steps[1].docString ?? '', /#keep-hash/)
  assert.equal(steps[2].text, 'def inlineObj = """')
  assert.match(steps[2].docString ?? '', /"x": 1/)
  assert.equal(steps[3].text, 'header X-Note =')
  assert.equal(steps[3].docString, 'single-line-doc')
  assert.equal(steps[4].text, 'method post')
  assert.equal(steps[5].text, 'status 400')
})

test('karate-project: distinct """ docstring payloads prevent karate-duplicate-scenario FP while identical payloads still flag', async () => {
  const distinctSource = [
    'Feature: Validation payloads',
    '  Scenario: rejects missing email',
    "    Given url 'https://api.example.com/orders'",
    '    And request',
    '      """',
    '      { "name": "Ada", "amount": 10 }',
    '      """',
    '    When method post',
    '    Then status 400',
    '',
    '  Scenario: rejects negative amount',
    "    Given url 'https://api.example.com/orders'",
    '    And request',
    '      """',
    '      { "email": "ada@example.com", "amount": -5 }',
    '      """',
    '    When method post',
    '    Then status 400'
  ].join('\r\n')
  const identicalSource = [
    'Feature: True duplicate payloads',
    '  Scenario: duplicate copy one',
    "    Given url 'https://api.example.com/orders'",
    '    And request',
    '      """',
    '      { "email": "dup@example.com", "amount": -1 }',
    '      """',
    '    When method post',
    '    Then status 400',
    '',
    '  Scenario: duplicate copy two',
    "    Given url 'https://api.example.com/orders'",
    '    And request',
    '      """',
    '        { "email": "dup@example.com",   "amount": -1 }',
    '      """',
    '    When method post',
    '    Then status 400'
  ].join('\n')

  await withTempProject({
    'distinct-payloads.feature': distinctSource,
    'identical-payloads.feature': identicalSource
  }, async (dir) => {
    const distinctPath = path.join(dir, 'distinct-payloads.feature')
    const identicalPath = path.join(dir, 'identical-payloads.feature')
    const ctx = await buildKarateContext([distinctPath, identicalPath])

    const distinctFeat = ctx.getFeature!(distinctPath)!
    const distinctIssues = parseKarate(distinctSource, distinctPath, ctx)
    assert.deepEqual(
      ctx.findDuplicatesFor(distinctPath, distinctFeat.scenarios[0].line),
      [],
      'distinct docstring payloads must not match exactSig'
    )
    assert.deepEqual(
      distinctIssues.filter(i => i.rule === 'karate-duplicate-scenario'),
      []
    )
    // Data variation duplicate still sees same step structure across the project when opted in
    const distinctOnlyCtx = await buildKarateContext([distinctPath])
    assert.equal(
      distinctOnlyCtx.findDataVariationsFor(distinctPath, distinctFeat.scenarios[0].line).length,
      1
    )

    const identicalFeat = ctx.getFeature!(identicalPath)!
    const identicalIssues = parseKarate(identicalSource, identicalPath, ctx)
    assert.equal(
      ctx.findDuplicatesFor(identicalPath, identicalFeat.scenarios[0].line).length,
      1,
      'identical docstring payloads (modulo whitespace) must still be caught as exact duplicates'
    )
    assert.equal(
      identicalIssues.filter(i => i.rule === 'karate-duplicate-scenario').length,
      2
    )
  })
})

// ── 8. R2 Audit Remediation: REST Assured ReDoS/Auth/Spec, Karate Quotes, Selenium 3-arg ─

test('R2 #7: rest-assured extractCallArgs is linear-time (no ReDoS on unclosed or nested calls)', () => {
  const unclosedGet = `import static io.restassured.RestAssured.given;\nclass A { @Test void t() { given()${'.get('.repeat(10_000)}; } }`
  const unclosedEq = `import static io.restassured.RestAssured.given;\nclass A { @Test void t() { Response r = given().get("/a"); ${'assertEquals('.repeat(8_000)}; } }`
  const nestedBalanced = `import static io.restassured.RestAssured.given;\nclass A { @Test void t() { given()${'.get('.repeat(5_000)}${')'.repeat(5_000)}; } }`

  for (const [label, payload] of [['unclosed .get(', unclosedGet], ['unclosed assertEquals(', unclosedEq], ['nested balanced .get(', nestedBalanced]]) {
    const t0 = performance.now()
    extractRestAssuredEndpoints(payload, 'ReDoSTest.java')
    const elapsed = performance.now() - t0
    assert.ok(elapsed < 300, `rest-assured ${label} took ${elapsed.toFixed(1)}ms (expected < 300ms)`)
  }
})

test('R2 #7: rest-assured isolates per-call auth in multi-call methods and tracks separate RequestSpecification declarations', () => {
  const src = `
import io.restassured.response.Response;
import io.restassured.specification.RequestSpecification;
import org.junit.jupiter.api.Test;
import static io.restassured.RestAssured.given;

public class MultiCallAuthTest {
  @Test
  void rejectsUnauthenticatedAccessAfterAuthedSetup() {
    String id = given().auth().oauth2("admin-tok").body("{}").when().post("/orders").then().statusCode(201).extract().path("id");
    given().when().get("/orders/" + id).then().statusCode(403);
  }

  @Test
  void otherUserCannotReadOrderWithSpec() {
    String id = given().header("Authorization", "Bearer userA").when().post("/orders").then().statusCode(201).extract().path("id");
    RequestSpecification userBSpec;
    userBSpec = given().basePath("/api/v3").header("Authorization", "Bearer userB");
    userBSpec.get("/orders/" + id).then().statusCode(404);
  }

  @Test
  void separateRequestSpecDeclarationBasePath() {
    RequestSpecification spec;
    spec = given().basePath("/api/v4");
    spec.get("/items").then().statusCode(200);
  }
}
`
  const eps = extractRestAssuredEndpoints(src, 'MultiCallAuthTest.java')
  assert.deepEqual(
    eps.map(e => `${e.verb} ${e.path} ${e.status} [${(e.kinds ?? []).join(',')}]`),
    [
      'POST /orders 201 [happy]',
      'GET /orders/:id 403 [unauth]',
      'POST /orders 201 [happy]',
      'GET /api/v3/orders/:id 404 [cross-user]',
      'GET /api/v4/items 200 [happy]'
    ]
  )
})

test('R2 #7: karate ignores triple-quotes inside quoted strings and comments without swallowing following scenarios', () => {
  const src = [
    'Feature: Quoted triple quotes',
    '  Scenario: string literals and comments with triple quotes',
    "    Given url 'https://api.example.com/orders'",
    `    * def q = '"""'`,
    `    * def d = "prefix \\"\\"\\" suffix"`,
    '    * def x = 1 # comment with """ inside',
    '    When method get',
    '    Then status 200',
    '',
    '  Scenario: following scenario stays visible',
    "    Given url 'https://api.example.com/items'",
    '    When method get',
    '    Then status 200'
  ].join('\n')

  const feat = parseFeature(src)
  assert.equal(feat.scenarios.length, 2)
  assert.equal(feat.scenarios[0].steps.length, 6)
  assert.equal(feat.scenarios[1].name, 'following scenario stays visible')
  assert.equal(feat.scenarios[1].steps.length, 3)
})

test('R2 #7: selenium-java catches 3-arg string-literal tautologies without false positives when all 3 differ', () => {
  const src = `
import org.junit.jupiter.api.Test;
import org.openqa.selenium.WebDriver;
import static org.junit.jupiter.api.Assertions.assertEquals;

public class ThreeArgTautologyTest {
  WebDriver driver;

  @Test
  void checksThreeArgLiterals() {
    assertEquals("msg", "a", "a");
    assertEquals("a", "a", "msg");
    assertEquals("msg", "a", "b");
    assertEquals("a", "b", "a");
  }
}
`
  const issues = parseSeleniumJava(src, 'ThreeArgTautologyTest.java')
    .filter(i => i.rule === 'selenium-tautological-assertion')
  assert.deepEqual(
    issues.map(i => ({ line: i.line, severity: i.severity })),
    [
      { line: 11, severity: 'critical' },
      { line: 12, severity: 'critical' }
    ]
  )
})
