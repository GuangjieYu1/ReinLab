import { describe, expect, it } from 'vitest';
import { renderChartSvg } from './slide-charts';
import { applySlideBackground, renderSlideElement, type SlideRenderHelpers } from './slide-renderer';
import { parseSceneActionEntries } from './scene-actions';
import { prepareInteractiveHtml } from './interactive-bridge';

class MiniEl {
  tagName: string;
  className = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  children: MiniEl[] = [];
  innerHTML = '';
  textContent = '';
  src = '';
  alt = '';
  onerror: (() => void) | null = null;
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  appendChild(child: MiniEl) {
    this.children.push(child);
    return child;
  }
  allHtml(): string {
    return [this.innerHTML, this.textContent, ...this.children.map((c) => c.allHtml())].join('\n');
  }
}

const helpers: SlideRenderHelpers = {
  esc: (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;'),
  sanitizeHtml: (h) => String(h ?? ''),
  renderMathInEl: () => {},
  katexHtml: (latex) => `<span class="katex">${latex}</span>`,
  renderRichMd: (md) => md,
  safeHttp: (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : ''),
  createElement: (tag: string) => new MiniEl(tag) as unknown as HTMLElement,
};

describe('slide-charts', () => {
  const sampleData = {
    labels: ['A', 'B', 'C', 'D'],
    legends: ['系列1', '系列2'],
    series: [
      [12, 25, -8, 19],
      [7, 14, 11, 22],
    ],
  };

  for (const chartType of ['column', 'bar', 'line', 'area', 'pie', 'ring', 'radar', 'scatter'] as const) {
    it(`renders non-empty SVG for ${chartType} chart`, () => {
      const svg = renderChartSvg(
        { chartType, width: 420, height: 240, data: sampleData, themeColors: ['#d95d1e', '#2563eb'] },
        `s1-${chartType}`,
      );
      expect(svg).toContain('<svg');
      expect(svg).toContain('curr-chart-svg');
    });
  }

  it('renders readable fallback when series is empty', () => {
    const html = renderChartSvg({ chartType: 'line', data: { labels: [], legends: [], series: [] } }, 'empty');
    expect(html).toContain('curr-chart-fallback');
  });
});

describe('slide-renderer', () => {
  it('renders chart, code, shape.text, arrow line, gradient bg, and unknown fallback', () => {
    const frame = new MiniEl('div') as unknown as HTMLElement;
    applySlideBackground(
      frame,
      {
        type: 'gradient',
        gradient: {
          type: 'linear',
          rotate: 120,
          colors: [
            { pos: 0, color: '#fff8ec' },
            { pos: 100, color: '#f2e8d5' },
          ],
        },
      },
      helpers.safeHttp,
    );
    expect(frame.style.background).toContain('linear-gradient');

    const chartEl = renderSlideElement(
      {
        id: 'el-chart',
        type: 'chart',
        left: 20,
        top: 40,
        width: 400,
        height: 220,
        chartType: 'line',
        data: { labels: ['1月', '2月', '3月'], legends: ['收益'], series: [[10, 22, 18]] },
      },
      'scene-1',
      0,
      helpers,
    ) as unknown as MiniEl;
    expect(chartEl.innerHTML).toContain('curr-chart-svg');

    const shapeEl = renderSlideElement(
      {
        id: 'el-shape',
        type: 'shape',
        left: 10,
        top: 10,
        width: 240,
        height: 80,
        viewBox: [100, 100],
        path: 'M 0 0 L 100 0 L 100 100 L 0 100 Z',
        fill: '#ffffff',
        outline: { width: 2, color: '#1a1a1a', style: 'dashed' },
        text: { content: '<p>核心卡片标题</p>', defaultColor: '#111111', align: 'middle' },
      },
      'scene-1',
      1,
      helpers,
    ) as unknown as MiniEl;
    expect(shapeEl.innerHTML).toContain('stroke="#1a1a1a"');
    expect(shapeEl.allHtml()).toContain('核心卡片标题');

    const lineEl = renderSlideElement(
      {
        id: 'el-line',
        type: 'line',
        left: 0,
        top: 0,
        width: 2,
        start: [0, 0],
        end: [120, 40],
        points: ['', 'arrow'],
        curve: [60, 0],
        color: '#d95d1e',
      },
      'scene-1',
      2,
      helpers,
    ) as unknown as MiniEl;
    expect(lineEl.innerHTML).toContain('<marker');
    expect(lineEl.innerHTML).toContain('marker-end="url(#scene-1-el-line-arr-e)"');

    const codeEl = renderSlideElement(
      {
        id: 'el-code',
        type: 'code',
        left: 0,
        top: 0,
        width: 360,
        height: 180,
        language: 'python',
        fileName: 'gcd.py',
        lines: [
          { id: 'L1', content: 'def gcd(a, b):' },
          { id: 'L2', content: '    return a if b == 0 else gcd(b, a % b)' },
        ],
      },
      'scene-1',
      3,
      helpers,
    ) as unknown as MiniEl;
    expect(codeEl.allHtml()).toContain('gcd.py');
    expect(codeEl.allHtml()).toContain('def gcd(a, b):');

    const unknownEl = renderSlideElement(
      { id: 'el-unk', type: 'audio', left: 0, top: 0, width: 120, height: 40, name: 'clip.mp3' },
      'scene-1',
      4,
      helpers,
    ) as unknown as MiniEl;
    expect(unknownEl.innerHTML).toContain('AUDIO');
  });
});

describe('scene-actions & interactive-bridge', () => {
  it('parses spotlight, widget_* commands, speech, and discussion beats', () => {
    const beats = parseSceneActionEntries(
      {
        title: 'Demo',
        actions: [
          { type: 'spotlight', elementId: 'el-1' },
          { type: 'widget_highlight', elementId: 'slider-n' },
          { type: 'widget_setState', state: { n: 12 } },
          { type: 'speech', text: '先试着拖动滑块看看变化。', agentName: '导师' },
          { type: 'discussion', topic: '为什么 15 和 3 重合？', prompt: '用自己的话解释', agentId: '同学' },
        ],
      },
      (h) => h,
    );
    expect(beats).toHaveLength(2);
    expect(beats[0].elId).toBe('el-1');
    expect(beats[0].widgetCommands.map((c) => c.messageType)).toEqual([
      'HIGHLIGHT_ELEMENT',
      'SET_WIDGET_STATE',
    ]);
    expect(beats[1].discussion?.topic).toContain('15 和 3');
  });

  it('strips blocking external scripts and injects bridge shim', () => {
    const out = prepareInteractiveHtml(
      '<html><head><script src="https://evil-cdn.example/lib.js"></script></head><body><button id="go">Go</button></body></html>',
      'tok-123',
    );
    expect(out).not.toContain('evil-cdn.example');
    expect(out).toContain('WIDGET_READY');
    expect(out).toContain('tok-123');
  });
});
