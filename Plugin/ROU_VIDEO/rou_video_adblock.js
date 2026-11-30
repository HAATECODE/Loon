/**
 * rou.video 广告过滤 —— Loon http-response 注入脚本
 *
 * 由 userscript 转换而来（原脚本作者：可莉，https://github.com/luestr/userscripts）
 * 原脚本：https://raw.githubusercontent.com/luestr/userscripts/main/adblock/rou_video_adblock.user.js
 *
 * 作用：
 *   1. 截取 rou.video 返回的 HTML，在 <head> 开头注入页面级去广告逻辑
 *      （隐藏广告位、删 /api/hop/ 跳转链接、关弹窗、点"跳过广告"、跳过贴片视频）
 *   2. 移除 CSP / Content-Length / Content-Encoding 响应头，让内联脚本得以执行
 *
 * 油猴脚本里的 @webRequest 网络拦截部分没有放在这里，而是由插件的 [Rule] / [URL Rewrite] 承担。
 * 配套插件：rou_video_adblock.plugin
 */

const MARK = '<!--rou-video-adblock-->';

/**
 * 注入到页面里的去广告逻辑（原 userscript 的页面层部分，逻辑保持不变）。
 * 这个函数在 Loon 里只做 toString()，不执行；真正执行是在 rou.video 页面中。
 */
function payload() {
  'use strict';
  const INSTANCE_KEY = '__rouVideoAdBlock';
  if (window[INSTANCE_KEY]?.active === true) return;

  const record = { active: true, stop: null };
  window[INSTANCE_KEY] = record;

  const state = {
    active: true,
    started: false,
    observer: null,
    cleanupTimer: null,
    historyPatched: false,
    originalPushState: null,
    originalReplaceState: null,
    wrappedPushState: null,
    wrappedReplaceState: null,
  };

  const AD_HOST_RE =
    /(^|\.)(magsrv\.com|tsyndicate\.com|ptelastaxo\.com|clammyendearedkeg\.com|clickadu\.com|clickadu\.net|mnaspm\.com|stripchat\.com)$/i;
  const AD_PATH_RE =
    /\/vast(?:\.php)?(?:[?#]|$)|\/ad-provider\.js(?:[?#]|$)|\/master\.spot\.js(?:[?#]|$)|\/bn\.js(?:[?#]|$)/i;
  const FIRST_PARTY_AD_PATH_RE = /^\/(?:js\/(?:clickadu|hilltop|stripchat)\.js|assets\/vast-client\.min-[^/]+\.js)$/;
  const AD_SCRIPT_SRC_RE =
    /(?:clickadu|hilltop|stripchat|tsyndicate|magsrv|ptelastaxo|clammyendearedkeg|mnaspm|smartpop|ad-provider)/i;
  const AD_IFRAME_SRC_RE = /(?:tsyndicate|magsrv|clickadu|ptelastaxo|clammyendearedkeg|mnaspm|stripchat|smartpop)/i;
  const AD_SLOT_SELECTOR =
    '[data-cl-spot], ins[data-zoneid], #ts_ad_native_bucxq, [id^="ts_ad_"], #exo-ad-provider, #player-container';
  const AD_IMG_SELECTOR = 'img[src*="/wm:0/"], img[alt="rou.video-banner"]';
  const STYLE_ID = 'rou-video-adblock-style';
  const HOP_PATH = '/api/hop/';

  function toUrl(raw) {
    if (!raw) return null;
    try {
      return new URL(String(raw), location.href);
    } catch {
      return null;
    }
  }

  function isFirstParty(url) {
    return (
      url.hostname === 'rou.video' ||
      url.hostname === 'www.rou.video' ||
      url.hostname.endsWith('.rou.video')
    );
  }

  function isBlockedUrl(raw) {
    const url = toUrl(raw);
    if (!url) return false;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (AD_HOST_RE.test(url.hostname)) return true;
    if (AD_PATH_RE.test(url.pathname + url.search)) return true;
    if (isFirstParty(url) && FIRST_PARTY_AD_PATH_RE.test(url.pathname)) return true;
    return false;
  }

  function installNetworkBlocking() {
    if (typeof window.fetch === 'function') {
      const nativeFetch = window.fetch;
      const patchedFetch = function patchedFetch(input) {
        let raw = '';
        if (typeof input === 'string') {
          raw = input;
        } else if (input && typeof input.url === 'string') {
          raw = input.url;
        } else if (input && typeof input.href === 'string') {
          raw = input.href;
        }
        if (isBlockedUrl(raw)) return Promise.reject(new TypeError('Blocked ad request'));
        return nativeFetch.apply(this, arguments);
      };
      try {
        window.fetch = patchedFetch;
      } catch {
        // window 对象被锁定时忽略，网络层规则仍然生效
      }
    }

    if (typeof XMLHttpRequest === 'function') {
      const proto = XMLHttpRequest.prototype;
      const nativeOpen = proto.open;
      const nativeSend = proto.send;
      const blockedRequests = new WeakSet();
      proto.open = function patchedOpen(method, url) {
        if (isBlockedUrl(String(url))) {
          blockedRequests.add(this);
          return;
        }
        return nativeOpen.apply(this, arguments);
      };
      proto.send = function patchedSend() {
        if (blockedRequests.has(this)) {
          window.setTimeout(() => {
            try {
              this.dispatchEvent(new ProgressEvent('error'));
            } catch {
              // 调用方可能已经丢弃了该请求
            }
          }, 0);
          return;
        }
        return nativeSend.apply(this, arguments);
      };
    }

    if (typeof window.open === 'function') {
      const nativeWindowOpen = window.open;
      window.open = function patchedWindowOpen(url) {
        if (isBlockedUrl(url)) return null;
        return nativeWindowOpen.apply(this, arguments);
      };
    }
  }

  function installScriptSrcGuard() {
    if (typeof HTMLScriptElement !== 'function') return;
    const proto = HTMLScriptElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'src');
    if (descriptor && typeof descriptor.get === 'function' && typeof descriptor.set === 'function') {
      try {
        Object.defineProperty(proto, 'src', {
          configurable: descriptor.configurable !== false,
          enumerable: descriptor.enumerable,
          get: descriptor.get,
          set(value) {
            if (isBlockedUrl(value)) {
              this.setAttribute('data-tm-ad-blocked', '1');
              return;
            }
            descriptor.set.call(this, value);
          },
        });
      } catch {
        // 退回到下面的 setAttribute 守卫
      }
    }
    const nativeSetAttribute = Element.prototype.setAttribute;
    try {
      Element.prototype.setAttribute = function patchedSetAttribute(name, value) {
        if (
          this instanceof HTMLScriptElement &&
          String(name).toLowerCase() === 'src' &&
          isBlockedUrl(value)
        ) {
          this.setAttribute('data-tm-ad-blocked', '1');
          return;
        }
        return nativeSetAttribute.apply(this, arguments);
      };
    } catch {
      // Element.prototype 不可配置时忽略
    }
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const parent = document.head || document.documentElement;
    if (!parent) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
            [data-cl-spot], ins[data-zoneid], #ts_ad_native_bucxq, [id^="ts_ad_"], #exo-ad-provider, #player-container, img[src*="/wm:0/"], img[alt="rou.video-banner"], div:has(> a[href*="/api/hop/"]), iframe[src*="tsyndicate"], iframe[src*="magsrv"], iframe[src*="clickadu"], iframe[src*="ptelastaxo"], a[href*="/api/hop/"] { display: none !important; }
        `;
    parent.appendChild(style);
  }

  function isHopLink(anchor) {
    const url = toUrl(anchor.getAttribute('href'));
    return !!url && isFirstParty(url) && url.pathname.startsWith(HOP_PATH);
  }

  function findAdCell(element) {
    let node = element;
    for (let depth = 0; depth < 3 && node; depth += 1) {
      if (
        node.classList &&
        node.classList.contains('min-w-0') &&
        node.classList.contains('grid') &&
        node.classList.contains('place-items-center')
      ) {
        return node;
      }
      node = node.parentElement;
    }
    return element;
  }

  function findAdHopUnit(anchor) {
    if (anchor.closest('[role="dialog"]')) return anchor.parentElement || anchor;
    let node = anchor;
    for (let depth = 0; depth < 2; depth += 1) {
      const parent = node.parentElement;
      if (!parent || parent === document.body) break;
      if (parent.querySelector('.rv-player')) break;
      if (parent.querySelector('a[href]:not([href*="/api/hop/"])')) break;
      node = parent;
    }
    return node;
  }

  function removeEmptyAdParent(parent) {
    if (!parent || parent === document.body || parent === document.documentElement) return;
    if (parent.children.length !== 0) return;
    let display = '';
    try {
      display = window.getComputedStyle(parent).display;
    } catch {
      display = '';
    }
    if (display.includes('grid') || display.includes('flex')) parent.remove();
  }

  function removeAdUnit(element, kind) {
    if (!element || !element.isConnected) return;
    let unit = element;
    if (kind === 'hop') {
      unit = findAdHopUnit(element);
    } else {
      unit = findAdCell(element);
    }
    const parent = unit.parentElement;
    unit.remove();
    removeEmptyAdParent(parent);
  }

  function closeAdDialog(dialog) {
    const closeButton = dialog.querySelector('[data-slot="dialog-close"]');
    if (closeButton instanceof HTMLElement) {
      closeButton.click();
      return;
    }
    dialog.remove();
    for (const overlay of document.querySelectorAll('[data-state="open"]')) {
      if (overlay === dialog || overlay.contains(dialog)) continue;
      let position = '';
      try {
        position = window.getComputedStyle(overlay).position;
      } catch {
        position = '';
      }
      if (position === 'fixed' && overlay.matches('[class*="inset-0"]')) overlay.remove();
    }
    if (document.body) document.body.style.pointerEvents = '';
  }

  function clickSkipButtons() {
    for (const button of document.querySelectorAll('.rv-player button')) {
      const text = (button.textContent || '').trim();
      if (text.includes('跳過廣告') || text.includes('跳过广告')) {
        button.click();
      }
    }
  }

  function skipVisibleAdVideo(video) {
    if (!(video instanceof HTMLVideoElement)) return;
    if (video.classList.contains('rv-player-video')) return;
    if (!video.closest('.rv-player')) return;
    if (!video.src && !video.currentSrc) return;
    video.muted = true;
    try {
      video.pause();
    } catch {
      // 元素可能已经脱离文档
    }
    try {
      video.dispatchEvent(new Event('ended'));
    } catch {
      // 忽略合成事件失败
    }
  }

  function handleVisibleAdVideos() {
    for (const player of document.querySelectorAll('.rv-player')) {
      for (const child of player.children) {
        if (child.tagName !== 'VIDEO') continue;
        if (child.classList.contains('rv-player-video')) continue;
        if (child.style.display === 'none') continue;
        skipVisibleAdVideo(child);
      }
    }
  }

  function cleanup() {
    if (!state.active) return;
    for (const script of document.querySelectorAll('script[src]')) {
      if (AD_SCRIPT_SRC_RE.test(script.src)) script.remove();
    }
    for (const script of document.querySelectorAll('script[data-tm-ad-blocked]')) {
      script.remove();
    }
    for (const slot of document.querySelectorAll(AD_SLOT_SELECTOR)) {
      if (slot.id === 'player-container') {
        slot.remove();
        continue;
      }
      removeAdUnit(slot, 'slot');
    }
    for (const frame of document.querySelectorAll('iframe[src]')) {
      if (AD_IFRAME_SRC_RE.test(frame.src)) removeAdUnit(frame, 'slot');
    }
    for (const anchor of document.querySelectorAll('a[href*="/api/hop/"]')) {
      if (!isHopLink(anchor)) continue;
      const dialog = anchor.closest('[role="dialog"]');
      removeAdUnit(anchor, 'hop');
      if (dialog) closeAdDialog(dialog);
    }
    for (const image of document.querySelectorAll(AD_IMG_SELECTOR)) {
      if (!image.isConnected) continue;
      const anchor = image.closest('a[href*="/api/hop/"]');
      if (anchor) {
        const dialog = anchor.closest('[role="dialog"]');
        removeAdUnit(anchor, 'hop');
        if (dialog) closeAdDialog(dialog);
      } else {
        image.remove();
      }
    }
    clickSkipButtons();
    handleVisibleAdVideos();
  }

  function scheduleCleanup() {
    if (!state.active || state.cleanupTimer !== null) return;
    state.cleanupTimer = window.setTimeout(() => {
      state.cleanupTimer = null;
      cleanup();
    }, 60);
  }

  function onAdClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    const anchor = target ? target.closest('a[href]') : null;
    if (!anchor || !isHopLink(anchor)) return;
    event.preventDefault();
    event.stopPropagation();
    removeAdUnit(anchor, 'hop');
    scheduleCleanup();
  }

  function onAdPlay(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    if (video.classList.contains('rv-player-video')) return;
    if (!video.closest('.rv-player')) return;
    if (!video.src && !video.currentSrc) return;
    window.setTimeout(() => skipVisibleAdVideo(video), 30);
  }

  function patchHistory() {
    if (state.historyPatched) return;
    state.originalPushState = history.pushState;
    state.originalReplaceState = history.replaceState;
    state.wrappedPushState = function wrappedPushState(...args) {
      const result = state.originalPushState.apply(this, args);
      scheduleCleanup();
      return result;
    };
    state.wrappedReplaceState = function wrappedReplaceState(...args) {
      const result = state.originalReplaceState.apply(this, args);
      scheduleCleanup();
      return result;
    };
    history.pushState = state.wrappedPushState;
    history.replaceState = state.wrappedReplaceState;
    state.historyPatched = true;
  }

  function onPopState() {
    scheduleCleanup();
  }

  function start() {
    if (!state.active || state.started) return;
    state.started = true;
    ensureStyle();
    document.addEventListener('click', onAdClick, true);
    document.addEventListener('auxclick', onAdClick, true);
    document.addEventListener('play', onAdPlay, true);
    window.addEventListener('popstate', onPopState);
    patchHistory();
    if (document.documentElement) {
      state.observer = new MutationObserver(scheduleCleanup);
      state.observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    cleanup();
  }

  function stop() {
    if (!state.active) return;
    state.active = false;
    record.active = false;
    state.observer?.disconnect();
    state.observer = null;
    if (state.cleanupTimer !== null) window.clearTimeout(state.cleanupTimer);
    state.cleanupTimer = null;
    document.removeEventListener('click', onAdClick, true);
    document.removeEventListener('auxclick', onAdClick, true);
    document.removeEventListener('play', onAdPlay, true);
    window.removeEventListener('popstate', onPopState);
    if (state.historyPatched) {
      if (history.pushState === state.wrappedPushState) history.pushState = state.originalPushState;
      if (history.replaceState === state.wrappedReplaceState) {
        history.replaceState = state.originalReplaceState;
      }
      state.historyPatched = false;
    }
    document.getElementById(STYLE_ID)?.remove();
    if (window[INSTANCE_KEY] === record) delete window[INSTANCE_KEY];
  }

  record.stop = stop;
  installNetworkBlocking();
  installScriptSrcGuard();
  if (document.documentElement) {
    start();
  } else {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  }
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted) stop();
  });
}

/* ───────────────────────── Loon 侧逻辑 ───────────────────────── */

function findKey(headers, name) {
  const keys = Object.keys(headers || {});
  for (const key of keys) {
    if (key.toLowerCase() === name) return key;
  }
  return undefined;
}

function injectSnippet(html, snippet) {
  // 优先插到 <head> 开头，保证在站内其它脚本之前执行（等价于油猴的 document-start）
  let match = html.match(/<head(?:\s[^>]*)?>/i);
  if (match) {
    const at = match.index + match[0].length;
    return html.slice(0, at) + snippet + html.slice(at);
  }
  match = html.match(/<html(?:\s[^>]*)?>/i);
  if (match) {
    const at = match.index + match[0].length;
    return html.slice(0, at) + '<head>' + snippet + '</head>' + html.slice(at);
  }
  return snippet + html;
}

function buildSnippet() {
  const source = payload.toString().replace(/<\/script/gi, '<\\/script');
  return MARK + '<script>(' + source + ')();</script>';
}

function main() {
  const headers = ($response && $response.headers) || {};
  const body = $response && $response.body;
  const typeKey = findKey(headers, 'content-type');
  const contentType = typeKey ? String(headers[typeKey]).toLowerCase() : '';

  // 非 HTML（接口 JSON、图片、字体等）直接放行
  if (typeof body !== 'string' || body.length === 0 || !contentType.includes('text/html')) {
    $done({});
    return;
  }
  // 已经注入过（例如上游缓存里带了我们插入的标记）就不再重复注入
  if (body.includes(MARK)) {
    $done({});
    return;
  }

  const newBody = injectSnippet(body, buildSnippet());

  const newHeaders = {};
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (
      lower === 'content-security-policy' ||
      lower === 'content-security-policy-report-only' ||
      lower === 'content-length' ||
      lower === 'content-encoding'
    ) {
      continue;
    }
    newHeaders[key] = headers[key];
  }

  console.log('[rou.video 去广告] 已注入页面脚本: ' + (($request && $request.url) || ''));
  $done({ headers: newHeaders, body: newBody });
}

main();

