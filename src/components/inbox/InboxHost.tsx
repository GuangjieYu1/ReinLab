import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Inbox } from 'lucide-react';
import InboxPanel from './InboxPanel';
import '../../styles/rhine.css';
import './inbox.css';
import { mockAdapter } from './mockInbox';
import type { InboxAdapter } from './inboxTypes';

// 收件箱的宿主：什么时候弹、入口按钮上的数字。
// 弹出时机（§13）：登录后到达终端时一次；从后台回到前台且离开超过 30 分钟时再一次；不是每来一条就打扰。
// adapter 默认用示例数据；接后端时由宿主传入 live 版，界面不变。

const AWAY_MS = 30 * 60_000;
/** 广播「收件箱可能有变化」：任何地方产生或处理了待办都可以发这个事件。 */
export const INBOX_REFRESH = 'reinlab:inbox-refresh';
let shared: InboxAdapter | null = null;
// 自动弹出一次就够：切换工作台会重新挂载入口按钮，不能每切一次弹一次
let autoOpened = false;
const defaultAdapter = () => (shared ??= mockAdapter());

export function useInboxCount(adapter: InboxAdapter) {
  const [n, setN] = useState<number | null>(null);
  const [riskN, setRiskN] = useState<number>(0);
  const refresh = useMemo(() => () => {
    const p1 = adapter.load()
      .then(({ promotions, approvals }) => setN(promotions.length + approvals.filter(a => a.state === 'pending').length))
      .catch(() => {});
    const p2 = adapter.reportFeed
      ? adapter.reportFeed().then(feed => setRiskN(feed.unreadRiskCount)).catch(() => {})
      : Promise.resolve();
    return Promise.all([p1, p2]);
  }, [adapter]);
  useEffect(() => {
    void refresh();
    // 别处产生了新的待办（比如档案删除确认卡或风险预警）时刷新数字；另外可见时每 30 秒兜底一次
    const on = () => void refresh();
    window.addEventListener(INBOX_REFRESH, on);
    const t = window.setInterval(() => { if (!document.hidden) on(); }, 30000);
    return () => { window.removeEventListener(INBOX_REFRESH, on); window.clearInterval(t); };
  }, [refresh]);
  return { n, setN, riskN, setRiskN, refresh };
}

export default function InboxHost({ autoOpen, adapter = defaultAdapter(), button = true, className }: {
  autoOpen: boolean; adapter?: InboxAdapter; button?: boolean; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const { n, setN, riskN, setRiskN, refresh } = useInboxCount(adapter);
  const opened = useRef(false), hiddenAt = useRef<number | null>(null);

  // 只在到达终端时看第一次的待办数字；风险预警不自动弹窗抢焦点（§4.1）
  useEffect(() => {
    if (!autoOpen || opened.current || autoOpened || n === null) return;
    opened.current = true; autoOpened = true;
    if (n > 0) setOpen(true);
  }, [autoOpen, n]);
  useEffect(() => {
    const onVis = () => {
      if (document.hidden) { hiddenAt.current = Date.now(); return; }
      void refresh();
      if (hiddenAt.current && Date.now() - hiddenAt.current > AWAY_MS) setOpen(true);
      hiddenAt.current = null;
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [refresh]);

  useEffect(() => { document.body.classList.toggle('ibx-lock', open); return () => document.body.classList.remove('ibx-lock'); }, [open]);

  return <>
    {button && <button className={`ibx-open ${className ?? ''}`} data-n={n ? n : undefined} data-risk-n={riskN ? riskN : undefined} onClick={() => setOpen(true)} aria-label={`收件箱${n ? `，${n} 件待处理` : ''}${riskN ? `，${riskN} 条未读风险预警` : ''}`}><Inbox size={14} /> 收件箱</button>}
    {/* 挂到 body：宿主（比如带 transform 的导航条）会把 position:fixed 限制在自己里面 */}
    {open && createPortal(<InboxPanel adapter={adapter} onRemaining={setN} onUnreadRisk={setRiskN} onClose={() => { setOpen(false); void refresh(); }} />, document.body)}
  </>;
}
