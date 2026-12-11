// 48：四面嵌进统一外壳（CreativeCompanionShell）时共用的入参。不传就是原来的独立面。
import type { CanvasFocus } from '../../../../../packages/contracts/src/creative';

/** 解语花 focus_canvas 发来的目标；nonce 每次自增，同一目标再发一次也会重新聚焦。 */
export type CanvasTarget = CanvasFocus & { nonce: number };
/** 作者在画布上点中的对象；label 是给右栏上下文条看的人话。 */
export type FocusPatch = Partial<Omit<CanvasFocus, 'face'>> & { label?: string | null };

export type EmbedProps = {
  /** 嵌入外壳：不画自己的 BenchFrame，也不画自己的助手栏。 */
  embedded?: boolean;
  canvasTarget?: CanvasTarget | null;
  onFocusChange?: (patch: FocusPatch) => void;
  /** 面内的跳转（如「打开这一场」）交给外壳切面。 */
  onNavigate?: (focus: CanvasFocus) => void;
  /** 外壳让各面重取数据（撤销、一轮对话结束后）；每次自增。 */
  refresh?: number;
};
