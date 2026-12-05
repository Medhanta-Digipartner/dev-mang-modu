import { useCallback, useEffect, useState } from 'react';
import { api, can, type Me } from './api.js';
import { Login } from './pages/Login.js';
import { AuditTrail } from './pages/AuditTrail.js';
import { Home } from './pages/Home.js';
import { ReportForm } from './pages/ReportForm.js';
import { DeviationPage } from './pages/DeviationPage.js';
import { Admin } from './pages/Admin.js';
import { CapaList, CapaPage } from './pages/Capas.js';
import { BatchTrends } from './pages/BatchTrends.js';
import { Alerts } from './components/Alerts.js';
import { setServerTime } from './clock.js';

type Page = 'home' | 'report' | 'deviation' | 'capas' | 'capa' | 'batch' | 'admin' | 'audit';

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [page, setPage] = useState<Page>('home');
  const [openId, setOpenId] = useState(0);
  // Phone width: the tabs fold behind one Menu button, as in the other products (desktop shows them as before).
  const [menuOpen, setMenuOpen] = useState(false);
  // A simulated plant says so on every screen, the sign-in screen too (GET /api/health needs no session); its server
  // time sets the screens' "now".
  const [simulated, setSimulated] = useState(false);
  useEffect(() => {
    void api<{ simulated?: boolean; serverTime?: string }>('GET', '/api/health', undefined, true)
      .then((h) => { setServerTime(h.serverTime); setSimulated(!!h.simulated); }, () => {});
  }, []);
  const banner = simulated && <div className="sim-banner" role="note">Simulated demo data · fictional plant</div>;

  const refresh = useCallback(async () => {
    // Signed out is a plain answer here, not a 401 (display rule, item 7).
    setMe((await api<{ me: Me | null }>('GET', '/api/session')).me);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (me === undefined) return <>{banner}<main className="page">Loading…</main></>;
  if (me === null) return <>{banner}<Login /></>;

  const logout = async () => {
    const r = await api<{ logoutUrl: string | null }>('POST', '/api/logout');
    // The next person starts on Home, not on the previous user's page.
    setPage('home');
    setMe(null);
    // Ends the core session too (shared terminals).
    if (r.logoutUrl) window.location.assign(r.logoutUrl);
  };
  const open = (id: number) => {
    setOpenId(id);
    setPage('deviation');
  };
  const openCapa = (id: number) => {
    setOpenId(id);
    setPage('capa');
  };
  const tab = (p: Page, label: string) => (
    <button className={page === p ? 'tab on' : 'tab'} onClick={() => setPage(p)}>{label}</button>
  );
  // Holders of only the old Admin codes (settings, audit) start on the Admin page, as before (D-43).
  const isAdmin = can(me, 'deviations.settings.manage')
    && me.permissions.every((p) => p === 'deviations.audit.read' || p === 'deviations.settings.manage');

  return (
    <>
      {banner}
      <header className="bar" onKeyDown={(e) => { if (e.key === 'Escape') setMenuOpen(false); }}>
        <span className="brand"><img src="/brand/dive-mark.svg" alt="" /><span><b>Medhanta DIVE</b></span></span>
        <button type="button" className="menu-btn" aria-expanded={menuOpen} aria-controls="top-menu" onClick={() => setMenuOpen(!menuOpen)}>
          <span className="menu-icon" aria-hidden="true" />Menu
        </button>
        <div id="top-menu" className={menuOpen ? 'menu-panel open' : 'menu-panel'}
          onClick={(e) => { if ((e.target as HTMLElement).closest('nav button, .who button')) setMenuOpen(false); }}>
        <nav>
          {!isAdmin && tab('home', 'Deviations')}
          {!isAdmin && tab('capas', 'CAPAs')}
          {!isAdmin && tab('batch', 'Batch check & trends')}
          {can(me, 'deviations.audit.read') && tab('audit', 'Audit trail')}
          {can(me, 'deviations.settings.manage') && tab('admin', 'Admin')}
        </nav>
        <span className="who">
          {me.fullName}
          <button className="link" onClick={logout}>Log out</button>
        </span>
        </div>
      </header>
      <main className="page">
        <Alerts me={me} />
        {page === 'home' && (isAdmin ? <Admin /> : <Home me={me} onReport={() => setPage('report')} onOpen={open} onCapas={() => setPage('capas')} />)}
        {page === 'report' && <ReportForm onDone={open} onCancel={() => setPage('home')} />}
        {page === 'deviation' && <DeviationPage key={openId} me={me} id={openId} onBack={() => setPage('home')} onOpenCapa={openCapa} onOpenDeviation={open} />}
        {page === 'capas' && <CapaList me={me} onOpen={openCapa} />}
        {page === 'batch' && <BatchTrends onOpen={open} />}
        {page === 'capa' && <CapaPage key={openId} me={me} id={openId} onBack={() => setPage('capas')} onOpenDeviation={open} onOpenCapa={openCapa} />}
        {page === 'admin' && <Admin />}
        {page === 'audit' && <AuditTrail />}
      </main>
    </>
  );
}
