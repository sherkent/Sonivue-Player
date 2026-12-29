/**
 * 舞台浮层：从下方拉起的整窗面板，盖住左栏，其余布局按正常播放页显示。
 * 浮层常驻在 DOM 里；顶栏、舞台页与播放条是共享节点，打开时搬进浮层，关闭动画结束后搬回原位。
 */

type StageState = 'closed' | 'opening' | 'open' | 'closing';

const OPEN_MS = 420;
const CLOSE_MS = 320;
const FALLBACK_PAD = 80;

export interface StageOpenOptions {
  animate?: boolean;
}

export interface StageCloseOptions {
  animate?: boolean;
}

export class StageOverlay {
  private readonly rootEl = document.documentElement;
  private readonly sheet = document.getElementById('stageSheet')!;
  private readonly stageApp = document.getElementById('stageApp')!;
  private readonly page = document.getElementById('stagePage')!;
  private readonly topbar = document.getElementById('topbar')!;
  private readonly dock = document.getElementById('dock')!;
  private readonly app = document.getElementById('app')!;

  private state: StageState = 'closed';
  private timer = 0;
  private lastFocus: HTMLElement | null = null;

  private topHome: { parent: HTMLElement; next: Node | null } | null = null;
  private pageHome: { parent: HTMLElement; next: Node | null } | null = null;
  private dockHome: { parent: HTMLElement; next: Node | null } | null = null;
  private topPh: HTMLElement | null = null;
  private dockPh: HTMLElement | null = null;

  /** 打开开始：用于切换顶栏标题与页面标题 */
  onOpen: (() => void) | null = null;
  /** 打开动画结束：用于重算歌词居中 */
  onOpened: (() => void) | null = null;
  /** 完全关闭并还原 DOM：用于恢复原页面文案 */
  onClosed: (() => void) | null = null;

  constructor() {
    this.sheet.addEventListener('transitionend', this.onTransitionEnd);
    document.addEventListener('keydown', this.onKeydown, true);
  }

  /** 打开过程（含上滑中）都算已打开，避免重复触发 */
  get isOpen(): boolean {
    return this.state === 'opening' || this.state === 'open';
  }

  /** 浮层是否还在屏幕上（含下滑收起的 closing），用于渲染门控 */
  get isVisible(): boolean {
    return this.state !== 'closed';
  }

  /** 正在上滑/下滑：渲染门控会冻结画面，避免全窗合成与 WebGL 抢帧 */
  get isAnimating(): boolean {
    return this.state === 'opening' || this.state === 'closing';
  }

  get isClosed(): boolean {
    return this.state === 'closed';
  }

  open(opts: StageOpenOptions = {}): void {
    if (this.state !== 'closed') return;
    const animate = opts.animate !== false && !this.prefersReducedMotion();

    this.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // 动画期间底页保持完整：占位里放一份不可交互的外观副本，原节点搬进浮层
    this.moveIn(animate);

    this.sheet.setAttribute('aria-hidden', 'false');
    this.app.inert = true;
    this.app.setAttribute('aria-hidden', 'true');
    this.onOpen?.();

    if (!animate) {
      this.sheet.classList.add('no-anim');
      this.state = 'open';
      this.rootEl.dataset.stage = 'open';
      // 读取一次布局把“无过渡”的终态落实，再解除，后续关闭正常带动画
      void this.sheet.offsetWidth;
      this.sheet.classList.remove('no-anim');
      this.focusInitial();
      this.onOpened?.();
      return;
    }

    // 先让基态（translateY(100%)）成为已计算样式，再切到 opening 触发过渡
    void this.sheet.offsetWidth;
    this.state = 'opening';
    this.rootEl.dataset.stage = 'opening';
    this.focusInitial();
    this.armTimer(OPEN_MS + FALLBACK_PAD, () => this.finalizeOpen());
  }

  close(opts: StageCloseOptions = {}): void {
    if (this.state !== 'opening' && this.state !== 'open') return;
    clearTimeout(this.timer);
    const animate = opts.animate !== false && !this.prefersReducedMotion();

    if (!animate) {
      this.sheet.classList.add('no-anim');
      this.state = 'closing';
      this.finalizeClose();
      // 在没有过渡的状态下落实关闭态，再解除 no-anim，避免下一帧补一段下滑动画
      void this.sheet.offsetWidth;
      this.sheet.classList.remove('no-anim');
      return;
    }

    this.state = 'closing';
    this.rootEl.dataset.stage = 'closing';
    // 下滑时底页逐渐露出：先把顶栏与播放条的外观副本放回占位，避免露出空块
    this.fillClones();
    this.armTimer(CLOSE_MS + FALLBACK_PAD, () => this.finalizeClose());
  }

  /* ── 状态收敛 ── */

  private finalizeOpen(): void {
    if (this.state !== 'opening') return;
    clearTimeout(this.timer);
    this.state = 'open';
    this.rootEl.dataset.stage = 'open';
    // 浮层已完全盖住底页，撤掉占位里的外观副本，只留等高空白撑住底页布局
    this.clearClones();
    this.onOpened?.();
  }

  private finalizeClose(): void {
    if (this.state !== 'closing' && this.state !== 'opening' && this.state !== 'open') return;
    clearTimeout(this.timer);
    this.state = 'closed';
    this.rootEl.dataset.stage = 'closed';
    this.sheet.setAttribute('aria-hidden', 'true');
    this.moveOut();
    this.app.inert = false;
    this.app.removeAttribute('aria-hidden');
    this.onClosed?.();

    const focus = this.lastFocus && this.lastFocus.isConnected ? this.lastFocus : document.getElementById('dockCoverBox');
    this.lastFocus = null;
    focus?.focus({ preventScroll: true });
  }

  private armTimer(ms: number, fn: () => void): void {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(fn, ms);
  }

  private readonly onTransitionEnd = (e: TransitionEvent): void => {
    if (e.target !== this.sheet || e.propertyName !== 'transform') return;
    if (this.state === 'opening') this.finalizeOpen();
    else if (this.state === 'closing') this.finalizeClose();
  };

  private prefersReducedMotion(): boolean {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  /* ── DOM 搬移与占位 ── */

  private moveIn(withClones: boolean): void {
    const shellMain = this.topbar.parentElement!;
    const viewHost = this.page.parentElement!;

    this.topHome = { parent: shellMain, next: this.topbar.nextSibling };
    this.pageHome = { parent: viewHost, next: this.page.nextSibling };
    this.dockHome = { parent: this.dock.parentElement!, next: this.dock.nextSibling };

    // 共享节点移走前先放等高占位，避免浮层上滑时底页顶栏/播放条位置跳动
    const topH = Math.round(this.topbar.getBoundingClientRect().height);
    this.topPh = this.makePlaceholder('stage-placeholder-top', topH);
    shellMain.insertBefore(this.topPh, this.topbar);

    const dockH = Math.round(this.dock.getBoundingClientRect().height);
    this.dockPh = this.makePlaceholder('stage-placeholder-dock', dockH);
    this.dockHome.parent.insertBefore(this.dockPh, this.dock);

    // 动画期间底页仍按原样显示顶栏与播放条：趁原节点还在原位先克隆进占位
    if (withClones) this.fillClones();

    this.stageApp.replaceChildren(this.topbar, this.page, this.dock);
    this.page.hidden = false;
  }

  private moveOut(): void {
    this.page.hidden = true;
    if (this.pageHome) this.restoreNode(this.page, this.pageHome.parent, this.pageHome.next);
    if (this.topHome) this.restoreNode(this.topbar, this.topHome.parent, this.topHome.next);
    if (this.dockHome) this.restoreNode(this.dock, this.dockHome.parent, this.dockHome.next);
    this.topPh?.remove();
    this.dockPh?.remove();
    this.topPh = null;
    this.dockPh = null;
    this.topHome = null;
    this.pageHome = null;
    this.dockHome = null;
  }

  private restoreNode(node: HTMLElement, parent: HTMLElement, next: Node | null): void {
    if (next && next.parentNode === parent) parent.insertBefore(node, next);
    else parent.appendChild(node);
  }

  private makePlaceholder(className: string, height: number): HTMLElement {
    const ph = document.createElement('div');
    ph.className = 'stage-placeholder ' + className;
    ph.setAttribute('aria-hidden', 'true');
    ph.inert = true;
    ph.style.height = height + 'px';
    return ph;
  }

  /** 把顶栏/播放条的外观副本放进占位（无 id、不可聚焦、不参与无障碍树） */
  private fillClones(): void {
    if (this.topPh) this.fillClone(this.topPh, this.topbar);
    if (this.dockPh) this.fillClone(this.dockPh, this.dock);
  }

  private fillClone(ph: HTMLElement, source: HTMLElement): void {
    const clone = source.cloneNode(true) as HTMLElement;
    clone.removeAttribute('id');
    clone.removeAttribute('hidden');
    clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
    clone.querySelectorAll('button,input,select,textarea,a').forEach((n) => n.setAttribute('tabindex', '-1'));
    clone.setAttribute('aria-hidden', 'true');
    ph.replaceChildren(clone);
  }

  private clearClones(): void {
    this.topPh?.replaceChildren();
    this.dockPh?.replaceChildren();
  }

  /** 打开后把焦点移到舞台内的底栏封面（它也是收起舞台的开关） */
  private focusInitial(): void {
    requestAnimationFrame(() => {
      if (!this.isOpen) return;
      const cover = document.getElementById('dockCoverBox');
      cover?.focus({ preventScroll: true });
    });
  }

  /* ── 焦点留在浮层内 ── */
  private readonly onKeydown = (e: KeyboardEvent): void => {
    if (e.key !== 'Tab' || !this.isOpen) return;
    const nodes = [...this.sheet.querySelectorAll<HTMLElement>(
      'button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
    )].filter((el) => el.getClientRects().length > 0 && !el.hasAttribute('hidden'));
    if (!nodes.length) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (!active || !this.sheet.contains(active)) {
      e.preventDefault();
      first.focus({ preventScroll: true });
    } else if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus({ preventScroll: true });
    }
  };
}
