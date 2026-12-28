/**
 * Interactive Widget Bridge for sandbox="allow-scripts" iframes.
 * - Unblocks external CDN links so interactive labs open instantly offline.
 * - Injects a lightweight error-reporting + postMessage shim.
 * - Dispatches OpenMAIC widget_* commands (HIGHLIGHT_ELEMENT / SET_WIDGET_STATE /
 *   ANNOTATE_ELEMENT / REVEAL_ELEMENT) only to the active iframe contentWindow.
 * - Reports runtime errors and live user observations back to the stage/POE bar.
 */

import type { WidgetCommand } from './scene-actions';

export interface InteractiveBridgeCallbacks {
  onReady?: (controls: string[]) => void;
  onEvent?: (info: { action: string; summary: string; state?: unknown }) => void;
  onError?: (message: string) => void;
}

export interface InteractiveBridgeHandle {
  sendCommand: (cmd: WidgetCommand) => boolean;
  isReady: () => boolean;
  dispose: () => void;
}

/**
 * Strip/defer blocking external CDN tags and inject a zero-dependency runtime
 * telemetry & error-capture shim tagged with a per-mount session token.
 */
export function prepareInteractiveHtml(rawHtml: string, bridgeToken: string): string {
  let html = String(rawHtml || '');
  const deferredScripts: string[] = [];

  // 1) Make external stylesheet links non-blocking
  html = html.replace(
    /<link\b([^>]*\brel=["']stylesheet["'][^>]*\bhref=["']https?:\/\/[^"']+["'][^>]*)>/gi,
    (m, attrs) => (/\bmedia=/i.test(attrs) ? m : `<link${attrs} media="print" onload="this.media='all'">`),
  );

  // 2) Defer KaTeX external scripts; strip other blocking external <script src="http...">
  html = html.replace(
    /<script\b[^>]*\bsrc=["'](https?:\/\/[^"']+)["'][^>]*>\s*<\/script>/gi,
    (_m, src) => {
      if (/katex/i.test(src)) deferredScripts.push(src);
      return '';
    },
  );

  const shim = `<script>(function(){
    var T=${JSON.stringify(bridgeToken)};
    if(typeof window.renderMathInElement!=='function'){window.renderMathInElement=function(){};}
    function post(obj){try{window.parent.postMessage(Object.assign({__reinlabBridge:T},obj),'*');}catch(e){}}
    window.addEventListener('error',function(ev){
      post({type:'WIDGET_ERROR',message:(ev&&ev.message)||'脚本运行异常'});
    });
    window.addEventListener('unhandledrejection',function(ev){
      var r=ev&&ev.reason;
      post({type:'WIDGET_ERROR',message:(r&&r.message)||String(r||'异步交互异常')});
    });
    window.addEventListener('message',function(ev){
      var d=ev&&ev.data;
      if(!d||typeof d!=='object')return;
      if(d.type==='HIGHLIGHT_ELEMENT'&&d.elementId){
        var t=document.getElementById(String(d.elementId))||document.querySelector('[data-widget-id="'+String(d.elementId).replace(/"/g,'')+'"]');
        if(t){t.style.outline='2.5px solid #d95d1e';t.style.outlineOffset='3px';setTimeout(function(){t.style.outline='';},2600);}
      }
    });
    var reportedReady=false;
    function markReady(){
      if(reportedReady)return;
      reportedReady=true;
      var ctrls=Array.prototype.slice.call(document.querySelectorAll('input,button,select,canvas,svg')).slice(0,12).map(function(n){return n.id||n.getAttribute('aria-label')||n.tagName.toLowerCase();});
      post({type:'WIDGET_READY',controls:ctrls});
    }
    var lastEvAt=0;
    function onUserInteract(ev){
      var now=Date.now();
      if(now-lastEvAt<320)return;
      lastEvAt=now;
      var el=ev&&ev.target;
      if(!el||!el.tagName)return;
      var tag=el.tagName.toLowerCase();
      if(['input','button','select'].indexOf(tag)<0&&!el.closest('button'))return;
      var lbl=el.getAttribute('aria-label')||el.title||el.id||(el.textContent||'').trim().slice(0,24)||tag;
      var val=tag==='input'||tag==='select'?String(el.value||''):'';
      post({type:'WIDGET_EVENT',action:tag,summary:val?(lbl+' = '+val):('操作了 '+lbl)});
    }
    if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',markReady);}else{setTimeout(markReady,60);}
    document.addEventListener('input',onUserInteract,true);
    document.addEventListener('change',onUserInteract,true);
    document.addEventListener('click',onUserInteract,true);
  })();</script>`;

  const katexLoader = deferredScripts.length
    ? `<script>(function(){var urls=${JSON.stringify(deferredScripts)};function load(i){if(i>=urls.length){if(typeof renderMathInElement==='function'){try{renderMathInElement(document.body,{delimiters:[{left:'$$',right:'$$',display:true},{left:'\\\\[',right:'\\\\]',display:true},{left:'\\\\(',right:'\\\\)',display:false},{left:'$',right:'$',display:false}],throwOnError:false});}catch(e){}}return;}var s=document.createElement('script');s.src=urls[i];s.async=false;s.onload=function(){load(i+1);};s.onerror=function(){load(i+1);};document.head.appendChild(s);}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',function(){load(0);});}else{load(0);}})();</script>`
    : '';

  const injected = `${shim}\n${katexLoader}`;
  return /<\/head>/i.test(html)
    ? html.replace(/<\/head>/i, () => `${injected}\n</head>`)
    : `${injected}\n${html}`;
}

export function mountInteractiveBridge(
  frame: HTMLIFrameElement,
  bridgeToken: string,
  callbacks: InteractiveBridgeCallbacks,
): InteractiveBridgeHandle {
  let ready = false;
  let disposed = false;
  const queued: WidgetCommand[] = [];

  const dispatch = (cmd: WidgetCommand): boolean => {
    if (disposed || !frame.contentWindow) return false;
    try {
      frame.contentWindow.postMessage(
        {
          type: cmd.messageType,
          ...cmd.payload,
          __reinlabBridge: bridgeToken,
        },
        '*',
      );
      return true;
    } catch {
      return false;
    }
  };

  const onMessage = (ev: MessageEvent) => {
    if (disposed) return;
    if (!frame.contentWindow || ev.source !== frame.contentWindow) return;
    const data = ev.data;
    if (!data || typeof data !== 'object') return;
    // Accept tagged shim messages or standard OpenMAIC WIDGET_* messages from this exact iframe
    if (data.__reinlabBridge && data.__reinlabBridge !== bridgeToken) return;
    const type = String(data.type || '');
    if (type === 'WIDGET_READY') {
      ready = true;
      const controls = Array.isArray(data.controls) ? data.controls.map(String) : [];
      callbacks.onReady?.(controls);
      while (queued.length) {
        const next = queued.shift();
        if (next) dispatch(next);
      }
    } else if (type === 'WIDGET_EVENT') {
      callbacks.onEvent?.({
        action: String(data.action || 'interact'),
        summary: String(data.summary || ''),
        state: data.state,
      });
    } else if (type === 'WIDGET_ERROR') {
      callbacks.onError?.(String(data.message || '交互教具运行异常'));
    }
  };

  window.addEventListener('message', onMessage);

  return {
    sendCommand: (cmd: WidgetCommand) => {
      if (disposed) return false;
      if (!ready) {
        queued.push(cmd);
        return true;
      }
      return dispatch(cmd);
    },
    isReady: () => ready,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      queued.length = 0;
      window.removeEventListener('message', onMessage);
    },
  };
}
