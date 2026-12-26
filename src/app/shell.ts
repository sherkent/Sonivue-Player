/** 应用一级页面。新增页面时在这里登记，DOM 只负责提供同名面板。 */
export const VIEW_IDS = ['player', 'library', 'settings', 'about'] as const;
export type ViewId = (typeof VIEW_IDS)[number];

interface ViewCopy {
  kicker: string;
  title: string;
  description: string;
}

const VIEW_COPY: Record<ViewId, ViewCopy> = {
  player: {
    kicker: '正在播放',
    title: '舞台',
    description: '让音乐驱动轨迹、柱阵与琴键',
  },
  library: {
    kicker: '本地媒体',
    title: '歌单',
    description: '整理、搜索并播放你的本地音乐',
  },
  settings: {
    kicker: '偏好设置',
    title: '设置',
    description: '主题、舞台内容、歌词同步与窗口行为',
  },
  about: {
    kicker: '应用信息',
    title: '关于',
    description: '版本、更新与开源致谢',
  },
};

function isViewId(value: string): value is ViewId {
  return (VIEW_IDS as readonly string[]).includes(value);
}

/**
 * 左侧导航与右侧页面的唯一状态源。
 * 页面用 hidden 切换，hash 只记录当前位置；浏览器前进/后退与刷新都能恢复同一页。
 */
export class AppShell {
  private currentView: ViewId = 'player';
  private readonly links = [...document.querySelectorAll<HTMLAnchorElement>('[data-view-link]')];
  private readonly panels = [...document.querySelectorAll<HTMLElement>('[data-view-panel]')];
  private readonly kicker = document.getElementById('viewKicker')!;
  private readonly title = document.getElementById('viewTitle')!;
  private readonly description = document.getElementById('viewDescription')!;

  constructor() {
    window.addEventListener('hashchange', this.syncFromLocation);
    window.addEventListener('popstate', this.syncFromLocation);
    this.apply(this.readLocation());
  }

  get view(): ViewId {
    return this.currentView;
  }

  /** 切到指定页面。history=false 用于全屏这类临时跳转，退出后恢复原地址。 */
  show(view: ViewId, history = true): void {
    if (history && window.location.hash !== '#' + view) {
      window.history.pushState(null, '', '#' + view);
    }
    this.apply(view);
  }

  private readonly syncFromLocation = (): void => {
    this.apply(this.readLocation());
  };

  private readLocation(): ViewId {
    const id = window.location.hash.slice(1);
    return isViewId(id) ? id : 'player';
  }

  private apply(view: ViewId): void {
    this.currentView = view;
    document.documentElement.dataset.view = view;
    for (const link of this.links) {
      const active = link.dataset.viewLink === view;
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    for (const panel of this.panels) {
      panel.hidden = panel.dataset.viewPanel !== view;
    }
    const copy = VIEW_COPY[view];
    this.kicker.textContent = copy.kicker;
    this.title.textContent = copy.title;
    this.description.textContent = copy.description;
    document.title = copy.title + ' · 声形 SONIVUE';
  }
}
