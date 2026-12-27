import type {
  Stop,
  StopCategory,
  StopDetox,
  StopDetoxRisk,
  StopLogistics,
  StopPlanB,
} from '../../../../../packages/contracts/src/explore';

export type StopCategoryMeta = {
  id: StopCategory;
  label: string;
  short: string;
  /** 地图/标签辅色（克制莱茵色系） */
  accent: string;
};

export const STOP_CATEGORY_LIST: StopCategoryMeta[] = [
  { id: 'photo', label: '旅拍点', short: '拍', accent: '#141213' },
  { id: 'food', label: '餐馆美食', short: '食', accent: '#c44b00' },
  { id: 'museum', label: '博物馆/展馆', short: '馆', accent: '#2c4a6e' },
  { id: 'cafe', label: '咖啡/茶室', short: '咖', accent: '#6d4c3d' },
  { id: 'sight', label: '景点/地标', short: '景', accent: '#235c45' },
  { id: 'market', label: '街区/市集', short: '逛', accent: '#6b3fa0' },
  { id: 'indoor', label: '室内备选', short: '避', accent: '#3d5a80' },
];

export const STOP_CATEGORY_MAP: Record<StopCategory, StopCategoryMeta> = Object.fromEntries(
  STOP_CATEGORY_LIST.map((m) => [m.id, m]),
) as Record<StopCategory, StopCategoryMeta>;

/** 优先使用显式 category；未填时按名称/理由做温和推断，老计划也能立刻有清晰图标。 */
export function inferStopCategory(stop: Pick<Stop, 'name' | 'category' | 'reason' | 'detail'>): StopCategory {
  if (stop.category && stop.category in STOP_CATEGORY_MAP) return stop.category;
  const hay = `${stop.name} ${stop.reason ?? ''}`;
  if (/博物|美术馆|展览|展馆|纪念馆|艺术中心|科技馆|故宫|遗址|书院/.test(hay)) return 'museum';
  if (/烤鸭|餐厅|餐馆|饭店|火锅|烧烤|小吃|海鲜|面馆|食堂|四季民福|全聚德|日料|早茶|酒楼|大排档|私房菜|小馆/.test(hay))
    return 'food';
  if (/咖啡|coffee|cafe|茶室|茶馆|甜品|烘焙|书店|酒吧|清吧/.test(hay)) return 'cafe';
  if (/夜市|市集|商业街|老街|胡同|步行街|文创园|买手|商城|太古里|三里屯|南锣/.test(hay)) return 'market';
  if (stop.detail?.logistics?.indoor || /室内|商场|温泉|备选|躲雨|避风/.test(hay)) return 'indoor';
  if (/公园|广场|码头|大桥|景区|风景区|海滨|栈道|海滩|山|湖|寺|塔|城墙|水城/.test(hay)) return 'sight';
  return 'photo';
}

/** 几何极简 16x16 SVG 图标（用于左侧列表、地图浮卡、详情页与类别切换器）。 */
export function StopCategoryIcon({ category, size = 14 }: { category: StopCategory; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    className: 'exl-cat-ico',
  };
  switch (category) {
    case 'food':
      // 餐具（叉 + 勺/刀）
      return (
        <svg {...common}>
          <path d="M5 3v7a3 3 0 0 0 6 0V3" />
          <path d="M8 3v18" />
          <path d="M17 3v18" />
          <path d="M17 3c2.2 0 3 2.5 3 5.5S19.2 13 17 13" />
        </svg>
      );
    case 'museum':
      // 古典展馆柱廊
      return (
        <svg {...common}>
          <path d="M3 9l9-5 9 5" />
          <path d="M4 20h16" />
          <path d="M6 10v10M10 10v10M14 10v10M18 10v10" />
        </svg>
      );
    case 'cafe':
      // 咖啡杯
      return (
        <svg {...common}>
          <path d="M4 9h12v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V9z" />
          <path d="M16 11h2.5a2.5 2.5 0 0 1 0 5H16" />
          <path d="M8 4v2M12 4v2" />
        </svg>
      );
    case 'sight':
      // 地标八角星/指针
      return (
        <svg {...common}>
          <path d="M12 2l2.6 6.4L21 11l-6.4 2.6L12 20l-2.6-6.4L3 11l6.4-2.6z" />
        </svg>
      );
    case 'market':
      // 手提袋/街区市集
      return (
        <svg {...common}>
          <path d="M5 8h14l-1.2 12H6.2L5 8z" />
          <path d="M9 8V6a3 3 0 0 1 6 0v2" />
        </svg>
      );
    case 'indoor':
      // 避雨屋檐/伞
      return (
        <svg {...common}>
          <path d="M3 12a9 9 0 0 1 18 0Z" />
          <path d="M12 12v7a2 2 0 0 1-4 0" />
        </svg>
      );
    case 'photo':
    default:
      // 相机取景框
      return (
        <svg {...common}>
          <path d="M4 8h3l1.6-2.5h6.8L17 8h3v11H4z" />
          <circle cx="12" cy="13.5" r="3.2" />
        </svg>
      );
  }
}

/** 在 Canvas 上绘制 MapLibre 用的类别小图标（白色 SDF 图标，可随状态着色）。 */
export function drawCategoryMapIcon(category: StopCategory): ImageData {
  const n = 28;
  const c = document.createElement('canvas');
  c.width = c.height = n;
  const g = c.getContext('2d')!;
  g.strokeStyle = '#ffffff';
  g.fillStyle = '#ffffff';
  g.lineWidth = 2.2;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  const s = n / 24;
  g.scale(s, s);
  switch (category) {
    case 'food':
      g.beginPath();
      g.moveTo(6, 4); g.lineTo(6, 11);
      g.moveTo(9, 4); g.lineTo(9, 20);
      g.moveTo(12, 4); g.lineTo(12, 11);
      g.moveTo(6, 11); g.lineTo(12, 11);
      g.moveTo(17, 4); g.lineTo(17, 20);
      g.moveTo(17, 4); g.quadraticCurveTo(21, 7, 17, 13);
      g.stroke();
      break;
    case 'museum':
      g.beginPath();
      g.moveTo(3, 9); g.lineTo(12, 4); g.lineTo(21, 9); g.closePath();
      g.moveTo(4, 20); g.lineTo(20, 20);
      g.moveTo(6.5, 10); g.lineTo(6.5, 20);
      g.moveTo(10.5, 10); g.lineTo(10.5, 20);
      g.moveTo(13.5, 10); g.lineTo(13.5, 20);
      g.moveTo(17.5, 10); g.lineTo(17.5, 20);
      g.stroke();
      break;
    case 'cafe':
      g.beginPath();
      g.rect(4, 9, 12, 9);
      g.moveTo(16, 11); g.arc(16, 13.5, 2.6, -Math.PI / 2, Math.PI / 2);
      g.moveTo(8, 5); g.lineTo(8, 7);
      g.moveTo(12, 5); g.lineTo(12, 7);
      g.stroke();
      break;
    case 'sight':
      g.beginPath();
      g.moveTo(12, 3); g.lineTo(14.5, 9.5); g.lineTo(21, 12); g.lineTo(14.5, 14.5);
      g.lineTo(12, 21); g.lineTo(9.5, 14.5); g.lineTo(3, 12); g.lineTo(9.5, 9.5);
      g.closePath();
      g.stroke();
      break;
    case 'market':
      g.beginPath();
      g.moveTo(5, 9); g.lineTo(19, 9); g.lineTo(17.8, 20); g.lineTo(6.2, 20); g.closePath();
      g.moveTo(9, 9); g.arc(12, 9, 3, Math.PI, 0);
      g.stroke();
      break;
    case 'indoor':
      g.beginPath();
      g.arc(12, 13, 8.5, Math.PI, 0); g.closePath();
      g.moveTo(12, 13); g.lineTo(12, 19.5);
      g.stroke();
      break;
    case 'photo':
    default:
      g.beginPath();
      g.rect(4, 8, 16, 11);
      g.moveTo(9, 8); g.lineTo(10.5, 5.5); g.lineTo(13.5, 5.5); g.lineTo(15, 8);
      g.stroke();
      g.beginPath();
      g.arc(12, 13.5, 2.8, 0, Math.PI * 2);
      g.stroke();
      break;
  }
  return g.getImageData(0, 0, n, n);
}

export const DETOX_RISK_TEXT: Record<StopDetoxRisk, string> = {
  green: '口碑稳 · 推荐去',
  yellow: '有雷点 · 需避坑',
  red: '高危慎去 · 建议换',
  unknown: '样本不足 · 未知',
};

const SHILL_TEXT: Record<StopDetox['shillRisk'], string> = {
  low: '刷评嫌疑低',
  medium: '刷评嫌疑中',
  high: '水军/刷评嫌疑高',
  unknown: '刷评嫌疑未知',
};

const TREND_TEXT: Record<NonNullable<StopDetox['trend']>['status'], string> = {
  stable: '口碑稳定',
  declining: '近期口碑下滑',
  improving: '近期口碑回升',
  closed_or_moved: '疑似闭店/搬迁',
  unknown: '近期变化未知',
};

const WEEKDAY_CN = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export function formatLogisticsBadges(logistics?: StopLogistics): string[] {
  if (!logistics) return [];
  const out: string[] = [];
  if (logistics.closedWeekdays?.length) {
    out.push(`${logistics.closedWeekdays.map((d) => WEEKDAY_CN[d] ?? `周${d}`).join('/')}闭馆`);
  }
  if (typeof logistics.releaseLeadDays === 'number') {
    out.push(`提前${logistics.releaseLeadDays}天${logistics.releaseTime ? ` ${logistics.releaseTime}` : ''}放票`);
  }
  const wait = (logistics.queueMin ?? 0) + (logistics.securityMin ?? 0);
  if (wait > 0) {
    const parts: string[] = [];
    if (logistics.queueMin) parts.push(`等位约${logistics.queueMin}分`);
    if (logistics.securityMin) parts.push(`安检约${logistics.securityMin}分`);
    out.push(parts.join('+'));
  }
  if (logistics.indoor) out.push('室内可避雨');
  if (logistics.openHours) out.push(logistics.openHours);
  return out;
}

/** 评论区「验毒体检卡」：可直接嵌入地图浮卡、机位详情页和群研简报。 */
export function DetoxCard({
  detox,
  logistics,
  planB,
  compact,
  onSwapPlanB,
}: {
  detox?: StopDetox;
  logistics?: StopLogistics;
  planB?: StopPlanB[];
  compact?: boolean;
  onSwapPlanB?: (candidateId?: string) => void;
}) {
  const badges = formatLogisticsBadges(logistics);
  if (!detox && badges.length === 0 && !planB?.length) return null;
  const risk = detox?.risk ?? 'unknown';

  return (
    <div className="exl-detox" data-risk={risk} data-compact={compact || undefined}>
      {detox && (
        <>
          <header className="exl-detox-head">
            <span className="exl-detox-pill" data-risk={risk}>
              {DETOX_RISK_TEXT[risk]}
            </span>
            <span className="exl-detox-shill" data-level={detox.shillRisk}>
              {SHILL_TEXT[detox.shillRisk]}
            </span>
            {detox.trend && detox.trend.status !== 'unknown' && (
              <span className="exl-detox-trend" data-st={detox.trend.status}>
                {detox.trend.windowDays ? `近${detox.trend.windowDays}天` : ''}
                {TREND_TEXT[detox.trend.status]}
              </span>
            )}
          </header>
          <p className="exl-detox-verdict">{detox.verdict}</p>
          {detox.trend?.summary && (
            <p className="exl-detox-sub">
              <b>口碑拐点：</b>
              {detox.trend.trigger ? `【${detox.trend.trigger}】` : ''}
              {detox.trend.summary}
            </p>
          )}
          {!compact && detox.shillSignals && detox.shillSignals.length > 0 && (
            <p className="exl-detox-sub">
              <b>刷评信号：</b>
              {detox.shillSignals.slice(0, 3).join('；')}
            </p>
          )}
          {detox.sarcasmSignals && detox.sarcasmSignals.length > 0 && (
            <p className="exl-detox-sub is-sarcasm">
              <b>反话/阴阳怪气：</b>
              {detox.sarcasmSignals.slice(0, compact ? 1 : 3).join(' / ')}
            </p>
          )}
          {detox.complaints && detox.complaints.length > 0 && (
            <ol className="exl-detox-complaints">
              {detox.complaints.slice(0, compact ? 2 : 3).map((c, idx) => (
                <li key={idx}>
                  <span>{c.text}</span>
                  {!compact && c.quote && <q>「{c.quote}」</q>}
                  {c.sourceUrl ? (
                    <a href={c.sourceUrl} target="_blank" rel="noreferrer">
                      {c.sourceName || '原帖'} ↗
                    </a>
                  ) : c.sourceName ? (
                    <em>{c.sourceName}</em>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
          {(detox.avoid || detox.queueTip) && (
            <div className="exl-detox-tips">
              {detox.avoid && (
                <span>
                  <b>避雷：</b>
                  {detox.avoid}
                </span>
              )}
              {detox.queueTip && (
                <span>
                  <b>省排队：</b>
                  {detox.queueTip}
                </span>
              )}
            </div>
          )}
        </>
      )}
      {badges.length > 0 && (
        <div className="exl-detox-logi">
          {badges.map((b, i) => (
            <span key={i}>{b}</span>
          ))}
        </div>
      )}
      {planB && planB.length > 0 && (
        <div className="exl-detox-planb">
          <b>已验毒 Plan B：</b>
          {planB.slice(0, compact ? 1 : 3).map((pb) => (
            <div key={pb.id} className="exl-planb-row">
              <span>
                <em>{pb.indoor ? '室内' : '替代'}</em> {pb.name}
                {typeof pb.distanceM === 'number'
                  ? ` · ${pb.distanceM >= 1000 ? `${(pb.distanceM / 1000).toFixed(1)}km` : `${pb.distanceM}m`}`
                  : ''}
                {' — '}
                {pb.verdict}
              </span>
              {onSwapPlanB && (
                <button type="button" className="rh-btn" onClick={() => onSwapPlanB(pb.id)}>
                  一键替换
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
