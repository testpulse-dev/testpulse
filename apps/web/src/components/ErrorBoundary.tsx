import { Component, type ErrorInfo, type ReactNode } from 'react'

interface State {
  error: Error | null
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Uncaught UI error:', error, info)
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="container">
          <div className="panel" role="alert">
            <h2>Something went wrong</h2>
            <p className="muted small">
              The dashboard hit an unexpected rendering error.
            </p>
            <div className="error" style={{ padding: '8px 0' }}>
              {this.state.error.message || 'Unknown error'}
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
              <button className="primary" onClick={() => window.location.reload()}>
                Reload page
              </button>
              <button className="ghost" onClick={() => this.setState({ error: null })}>
                Try again
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
