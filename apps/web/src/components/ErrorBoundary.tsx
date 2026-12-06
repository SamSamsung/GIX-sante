import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  error: Error | null;
}

/** Pare-feu global React : évite un écran blanc en cas d'erreur de rendu inattendue. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('GIX Santé · erreur de rendu', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="screen">
          <main className="page" style={{ paddingTop: 48 }}>
            <div className="card">
              <strong className="card-title">Une erreur est survenue</strong>
              <p className="muted" style={{ fontSize: 14, lineHeight: 1.5 }}>
                L’écran n’a pas pu s’afficher correctement ({this.state.error.message || 'erreur inconnue'}). Tes données enregistrées ne sont pas perdues.
              </p>
              <button
                className="btn primary"
                onClick={() => {
                  this.setState({ error: null });
                  location.reload();
                }}
              >
                Recharger l’application
              </button>
            </div>
          </main>
        </div>
      );
    }
    return this.props.children;
  }
}
