import { remember } from '../session.js';

// Sign-on goes through Medhanta core (D-43): the button sends the browser to core's sign-in page.
// ended: a signed-in screen was showing when the session ended (P-12); Sign in comes back to the same page.
export function Login({ ended = false }: { ended?: boolean }) {
  return (
    <main className="page narrow login">
      <h1><img className="login-logo" src="/brand/dive-logo.svg" alt="Medhanta DIVE" /></h1>
      <p className="muted">Report deviations and follow CAPAs. Sign in with your own Medhanta login.</p>
      <div className="card">
        {ended && <p className="notice session-ended" role="status">Your session has ended. Sign in again.</p>}
        <a className="button primary" href="/login" onClick={remember}>Sign in</a>
      </div>
    </main>
  );
}
