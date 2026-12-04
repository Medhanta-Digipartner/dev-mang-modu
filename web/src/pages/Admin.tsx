import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type NamedItem, type Settings } from '../api.js';
import { useReason } from '../components/ReasonDialog.js';

// R7-12: the reason is asked in an in-app dialog.
const question = (what: string) => `Reason for ${what} (e.g. change control number)`;

// Admin: site name, target closure days (D-10) and the two short lists (D-12). Every change is audited (CP-07).
export function Admin() {
  const [s, setS] = useState<Settings | null>(null);
  const [notice, setNotice] = useState('');
  const [ask, reasonDialog] = useReason();
  useEffect(() => {
    void api<Settings>('GET', '/api/settings').then(setS);
  }, []);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const reason = await ask(question('changing the settings'));
    if (!reason || !s) return;
    await api('PUT', '/api/settings', { ...s, reason });
    setNotice('Settings saved.');
  };
  if (!s) return <p>Loading…</p>;
  const num = (k: keyof Settings) => (e: { target: { value: string } }) => setS({ ...s, [k]: Number(e.target.value) });
  return (
    <>
      <h1>Admin</h1>
      {reasonDialog}
      {notice && <p className="notice">{notice}</p>}
      <form className="card" onSubmit={save}>
        <h2>Site and target dates</h2>
        <label>Site name<input value={s.siteName} onChange={(e) => setS({ ...s, siteName: e.target.value })} /></label>
        <div className="grid3">
          <label>Minor: days to close<input type="number" min={1} max={365} value={s.targetDaysMinor} onChange={num('targetDaysMinor')} /></label>
          <label>Major: days to close<input type="number" min={1} max={365} value={s.targetDaysMajor} onChange={num('targetDaysMajor')} /></label>
          <label>Critical: days to close<input type="number" min={1} max={365} value={s.targetDaysCritical} onChange={num('targetDaysCritical')} /></label>
        </div>
        <div className="actions"><button className="primary" type="submit">Save settings</button></div>
      </form>
      <Areas />
      <List title="Deviation types" path="deviation-types" />
    </>
  );
}

// A-2 (other products round 3): with master data linked, the areas are master data's (with their rooms), kept there.
// The local list (areas of older reports, and of a site without master data) stays readable below, without the areas
// the app made for automatic reports and OOS.
function Areas() {
  const [md, setMd] = useState<{ areas: { name: string; rooms: string[] }[] | null; note: string | null } | null>(null);
  useEffect(() => {
    void api<typeof md>('GET', '/api/master-areas').then(setMd).catch(() => setMd({ areas: null, note: null }));
  }, []);
  if (!md) return null;
  if (!md.areas) return <List title="Areas" path="areas" />;
  return (
    <>
      <section className="card">
        <h2>Areas (from master data)</h2>
        <p className="muted small">Reports pick a room; its area comes from master data. Areas and rooms are changed in master data.</p>
        {md.note && <p className="error">{md.note}</p>}
        <ul className="plain">
          {md.areas.map((a) => <li key={a.name}><b>{a.name}</b> <span className="muted small">{a.rooms.join(', ')}</span></li>)}
        </ul>
      </section>
      <details className="card">
        <summary>Areas of older reports (kept here)</summary>
        <List title="Areas of older reports" path="areas" />
      </details>
    </>
  );
}

// Areas the app makes for automatic reports (product names) are not listed for editing.
const appMade = (path: string, i: NamedItem) => path === 'areas' && /\(automatic\)$/.test(i.name);

function List({ title, path }: { title: string; path: string }) {
  const [items, setItems] = useState<NamedItem[]>([]);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [ask, reasonDialog] = useReason();
  const load = async () => setItems(await api<NamedItem[]>('GET', `/api/${path}`));
  useEffect(() => {
    void load();
  }, []);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api('POST', `/api/${path}`, { name });
      setName('');
      await load();
    } catch (err) {
      setError(err instanceof ApiError && err.code === 'name_taken' ? 'That name exists already.' : 'Could not add it.');
    }
  };
  // S14 (D-36): a lab / OOS type makes its investigations use the KT checklist.
  const toggleLab = async (i: NamedItem & { labOos?: boolean }) => {
    const reason = await ask(question(`${i.labOos ? 'unmarking' : 'marking'} ${i.name} as a lab / OOS type`));
    if (!reason) return;
    await api('PATCH', `/api/deviation-types/${i.id}/lab`, { labOos: !i.labOos, reason });
    await load();
  };
  // D-52: the usual deviation types in one click; any already on the list are left as they are.
  const addDefaults = async () => {
    setError('');
    const r = await api<{ added: string[] }>('POST', '/api/deviation-types/defaults');
    setError(r.added.length ? '' : 'The usual types are all on the list already.');
    await load();
  };
  const toggle = async (i: NamedItem) => {
    const reason = await ask(question(`${i.active ? 'deactivating' : 'reactivating'} ${i.name}`));
    if (!reason) return;
    await api('PATCH', `/api/${path}/${i.id}`, { active: !i.active, reason });
    await load();
  };
  return (
    <section className="card">
      {reasonDialog}
      <h2>{title}</h2>
      <form className="row" onSubmit={add}>
        <input aria-label={`New ${title.toLowerCase()}`} placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit">Add</button>
        {path === 'deviation-types' && <button type="button" onClick={addDefaults}>Add the usual types</button>}
      </form>
      {error && <p className="error">{error}</p>}
      <ul className="plain">
        {items.filter((i) => !appMade(path, i)).map((i) => (
          <li key={i.id}>
            {i.active ? i.name : <s>{i.name}</s>} <button className="link" onClick={() => toggle(i)}>{i.active ? 'Deactivate' : 'Reactivate'}</button>
            {path === 'deviation-types' && <>
              {(i as NamedItem & { labOos?: boolean }).labOos && <span className="chip chip-info">lab / OOS: KT checklist</span>}
              <button className="link" onClick={() => toggleLab(i)}>{(i as NamedItem & { labOos?: boolean }).labOos ? 'Not a lab type' : 'Mark as lab / OOS'}</button>
            </>}
          </li>
        ))}
      </ul>
    </section>
  );
}
