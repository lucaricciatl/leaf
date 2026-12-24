// PDF preview pane built on PDF.js: continuous pages, zoom, SyncTeX hit highlighting.
import * as pdfjs from 'pdfjs-dist/build/pdf.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', location.href).href;

// A first-page thumbnail for the project list: render small, keep it sharp on
// retina, tear the document down again (these are one-shot previews, not preview
// panes). Returns a PNG data URL plus the page count.
export async function renderThumb(bytes, { width = 96, dpr = 2 } = {}) {
  const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise;
  try {
    const page = await doc.getPage(1);
    const base1 = page.getViewport({ scale: 1 });
    const view = page.getViewport({ scale: (width * dpr) / base1.width });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(view.width));
    canvas.height = Math.max(1, Math.floor(view.height));
    await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport: view }).promise;
    return { url: canvas.toDataURL('image/png'), pages: doc.numPages, w: Math.round(base1.width), h: Math.round(base1.height) };
  } finally {
    try { doc.destroy(); } catch (_) {}
  }
}

export class PdfView {
  constructor({ scrollEl, pagesEl, onPage }) {
    this.scrollEl = scrollEl;
    this.pagesEl = pagesEl;
    this.onPage = onPage || (() => {});
    this.doc = null;
    this.scale = 1;            // CSS px per PDF point
    this.pages = [];           // {num, el, canvas, renderedScale, busy}
    this.observer = null;
    this.raf = 0;
    this.mode = 'fit';
    this.scrollEl.addEventListener('scroll', () => this.schedulePageUpdate(), { passive: true });
    this.pagesEl.addEventListener('dblclick', (e) => this.handleDoubleClick(e));
  }

  get pageCount() { return this.doc ? this.doc.numPages : 0; }

  destroy() {
    if (this.observer) this.observer.disconnect();
    this.observer = null;
    if (this.doc) { try { this.doc.destroy(); } catch (_) {} }
    this.doc = null;
    this.pages = [];
    this.pagesEl.innerHTML = '';
  }

  async load(bytes, opts = {}) {
    const had = !!this.doc;
    const anchor = had && opts.keepScroll ? this.anchor() : null;
    const prevScale = this.scale;
    this.destroy();

    this.doc = await pdfjs.getDocument({
      data: bytes,
      isEvalSupported: false,
      useSystemFonts: true,
    }).promise;

    const vp = (await this.doc.getPage(1)).getViewport({ scale: 1 });
    this.pageW = vp.width;
    this.pageH = vp.height;
    this.scale = had && opts.keepScroll ? prevScale : this.fitScaleFor(this.pageW);
    if (!had) this.mode = 'fit';
    this.build();
    if (anchor) this.scrollToAnchor(anchor);
    else this.scrollEl.scrollTop = 0;
    this.renderVisible();
    this.emitPage();
    return this.doc.numPages;
  }

  fitScaleFor(w) {
    const avail = Math.max(200, this.scrollEl.clientWidth - 44);
    return Math.max(0.2, Math.min(4, avail / w));
  }

  refit() {
    if (this.mode !== 'fit' || !this.doc) return;
    const next = this.fitScaleFor(this.pageW);
    if (Math.abs(next - this.scale) > 0.002) this.setScale(next, { keepMode: true });
  }

  build() {
    this.pagesEl.innerHTML = '';
    this.pages = [];
    for (let n = 1; n <= this.doc.numPages; n++) {
      const el = document.createElement('div');
      el.className = 'page';
      el.dataset.page = String(n);
      el.style.width = Math.round(this.pageW * this.scale) + 'px';
      el.style.height = Math.round(this.pageH * this.scale) + 'px';
      const ph = document.createElement('div');
      ph.className = 'ph';
      ph.textContent = String(n);
      el.appendChild(ph);
      this.pagesEl.appendChild(el);
      this.pages.push({ num: n, el, canvas: null, renderedScale: 0, busy: false });
    }
    if (this.observer) this.observer.disconnect();
    this.observer = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) this.renderPage(+e.target.dataset.page);
    }, { root: this.scrollEl, rootMargin: '1000px 0px' });
    for (const p of this.pages) this.observer.observe(p.el);
  }

  async renderPage(n) {
    const p = this.pages[n - 1];
    if (!p || !this.doc) return;
    if (p.canvas && Math.abs(p.renderedScale - this.scale) < 0.002) return;
    if (p.busy) { p.pendingScale = this.scale; return; }
    p.busy = true;
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    try {
      const page = await this.doc.getPage(n);
      const viewport = page.getViewport({ scale: this.scale * dpr });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      const ctx = canvas.getContext('2d', { alpha: false });
      await page.render({ canvasContext: ctx, viewport }).promise;
      if (p.num !== n) { p.busy = false; return; }
      const ph = p.el.querySelector('.ph');
      if (ph) ph.remove();
      if (p.canvas) p.canvas.remove();
      p.canvas = canvas;
      p.el.insertBefore(canvas, p.el.firstChild);
      p.renderedScale = this.scale;
    } catch (err) {
      console.warn('pdf: render failed on page', n, err);
    }
    p.busy = false;
    if (p.pendingScale && Math.abs(p.pendingScale - this.scale) < 0.002) {
      p.pendingScale = 0;
      this.renderPage(n);
    }
  }

  renderVisible() {
    if (!this.doc) return;
    const top = this.scrollEl.scrollTop - 1000;
    const bottom = this.scrollEl.scrollTop + this.scrollEl.clientHeight + 1000;
    for (const p of this.pages) {
      const y = p.el.offsetTop;
      if (y + p.el.offsetHeight >= top && y <= bottom) this.renderPage(p.num);
    }
  }

  schedulePageUpdate() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.emitPage();
    });
  }

  emitPage() {
    if (!this.doc) { this.onPage(0); return; }
    const mid = this.scrollEl.scrollTop + this.scrollEl.clientHeight * 0.35;
    let best = 1;
    for (const p of this.pages) if (p.el.offsetTop <= mid) best = p.num;
    this.onPage(best);
  }

  setScale(scale, opts = {}) {
    if (!this.doc) return;
    const anchor = this.anchor();
    this.scale = Math.max(0.2, Math.min(5, scale));
    if (!opts.keepMode) this.mode = 'custom';
    for (const p of this.pages) {
      p.el.style.width = Math.round(this.pageW * this.scale) + 'px';
      p.el.style.height = Math.round(this.pageH * this.scale) + 'px';
      p.renderedScale = 0;
    }
    this.scrollToAnchor(anchor);
    this.renderVisible();
  }

  anchor() {
    if (!this.doc) return null;
    const top = this.scrollEl.scrollTop;
    for (const p of this.pages) {
      const y = p.el.offsetTop;
      if (y <= top + 6 && y + p.el.offsetHeight > top + 6) {
        return { page: p.num, frac: (top + 6 - y) / p.el.offsetHeight };
      }
    }
    return { page: 1, frac: 0 };
  }

  scrollToAnchor(a) {
    const p = this.pages[(a.page || 1) - 1];
    if (!p) return;
    this.scrollEl.scrollTop = p.el.offsetTop - 8 + (a.frac || 0) * p.el.offsetHeight;
  }

  currentPage() {
    const a = this.anchor();
    return a ? a.page : 1;
  }

  /** Scroll to a SyncTeX hit. x, y are PDF points from the page's top-left corner. */
  scrollToPage(page, x, y, size) {
    const p = this.pages[page - 1];
    if (!p) return;
    const s = this.scale;
    this.lastHit = { page, x, y, at: Date.now() };
    this.scrollEl.scrollTo({ top: Math.max(0, p.el.offsetTop - 24 + (y || 0) * s), behavior: 'smooth' });
    if (x != null && y != null) {
      const hit = document.createElement('div');
      hit.className = 'sync-hit';
      hit.style.left = Math.max(0, x * s - 3) + 'px';
      hit.style.top = Math.max(0, y * s - 2) + 'px';
      hit.style.width = Math.max(20, (size && size.w ? size.w : 9) * s) + 'px';
      hit.style.height = Math.max(10, (size && size.h ? size.h : 1.6) * s) + 'px';
      p.el.appendChild(hit);
      setTimeout(() => hit.remove(), 1800);
    }
    setTimeout(() => this.emitPage(), 60);
  }

  pointFromEvent(e) {
    const pageEl = e.target.closest && e.target.closest('.page');
    if (!pageEl) return null;
    const rect = pageEl.getBoundingClientRect();
    const s = this.scale;
    return {
      page: +pageEl.dataset.page,
      x: (e.clientX - rect.left) / s,
      y: (e.clientY - rect.top) / s,
    };
  }

  handleDoubleClick(e) {
    const pt = this.pointFromEvent(e);
    if (pt && this.onInverse) this.onInverse(pt);
  }
}
