import { useState, type FormEvent, type ReactNode } from 'react';

// R7-12: the reason for a change asked in an in-app dialog, not the browser's prompt(). `ask(question)` opens it and
// gives the typed reason, or undefined when cancelled; render `dialog` once in the page.
export function useReason(): [(question: string) => Promise<string | undefined>, ReactNode] {
  const [open, setOpen] = useState<{ question: string; done: (r: string | undefined) => void } | null>(null);
  const ask = (question: string) => new Promise<string | undefined>((done) => setOpen({ question, done }));
  const close = (r: string | undefined) => {
    open?.done(r);
    setOpen(null);
  };
  return [ask, open && <ReasonDialog key={open.question} question={open.question} onDone={close} />];
}

function ReasonDialog({ question, onDone }: { question: string; onDone: (reason: string | undefined) => void }) {
  const [reason, setReason] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (reason.trim()) onDone(reason.trim());
  };
  return (
    <div className="overlay" role="dialog" aria-modal="true">
      <form className="card dialog" onSubmit={submit}>
        <h2>Reason</h2>
        <label>{question}<input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        <div className="actions">
          <button type="button" onClick={() => onDone(undefined)}>Cancel</button>
          <button className="primary" type="submit" disabled={!reason.trim()}>OK</button>
        </div>
      </form>
    </div>
  );
}
