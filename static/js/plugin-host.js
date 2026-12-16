import { api, escapeHtml, showToast } from './ui.js';

// 仅加载后端注册的可信内置插件。全局事件由主程序按浮层优先级转发，不由插件监听 document。
export function createPluginHost({ openImage, navigate }) {
  const entries = new Map();
  let current = null;

  async function register() {
    try {
      const { plugins } = await api('/api/plugins');
      for (const info of plugins) {
        if (info.api_version !== 1 || !/^[a-z][a-z0-9-]*$/.test(info.id) ||
            document.getElementById(`view-${info.id}`)) continue;
        const root = document.createElement('section');
        root.id = `view-${info.id}`;
        root.className = 'view-section';
        root.dataset.plugin = info.id;
        const button = document.createElement('button');
        button.className = 'nav-btn';
        button.dataset.view = info.id;
        button.setAttribute('aria-pressed', 'false');
        if (info.icon_path) {
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          const path = document.createElementNS(svg.namespaceURI, 'path');
          path.setAttribute('d', info.icon_path);
          svg.setAttribute('viewBox', '0 0 24 24');
          svg.setAttribute('class', 'icon');
          svg.setAttribute('aria-hidden', 'true');
          svg.append(path);
          button.append(svg);
        }
        button.append(info.name);
        button.onclick = () => navigate(info.id);
        entries.set(info.id, { info, root });
        document.querySelector('.main-content').append(root);
        document.querySelector('.main-nav').append(button);
      }
    } catch (error) {
      console.warn('无法获取内置插件，请检查 Python 服务版本', error);
      showToast('插件列表不可用，请重启 Python 服务。工作台仍可使用。', 'error');
    }
  }

  async function mount(entry) {
    const { info: { id, frontend }, root } = entry;
    const base = `/plugins/${id}/static/`;
    root.textContent = '正在加载工具…';
    const url = path => `/api/${id}/${path}`;
    const [module, template, css] = await Promise.all([
      import(base + frontend.entry), text(base + frontend.template), text(base + frontend.style),
    ]);
    if (!entries.has(id)) return;
    const style = document.createElement('style');
    style.textContent = css;
    root.innerHTML = template; // 随代码发布的静态模板，不含用户数据
    root.prepend(style);
    const controller = module.createPlugin({
      root, url, api: (path, options) => api(url(path), options),
      ui: { openImage, toast: showToast, escapeHtml },
    });
    entry.controller = controller;
    controller.mount();
    if (current === entry) controller.activate();
  }

  function release(entry) {
    try { entry.controller?.destroy(); } catch (error) { console.error(error); }
    entry.controller = null;
    entry.root.replaceChildren();
  }

  function failed(entry, error) {
    console.error('插件加载失败', error);
    release(entry);
    entry.root.textContent = '工具暂时不可用，请检查插件文件或重启服务。';
    const retry = document.createElement('button');
    retry.className = 'btn btn-secondary';
    retry.textContent = '重新加载';
    retry.onclick = () => select(entry.info.id);
    entry.root.append(retry);
  }

  function select(id) {
    const next = entries.get(id);
    if (current && current !== next) {
      try { current.controller?.deactivate(); } catch (error) { failed(current, error); }
    }
    current = next;
    if (!next || next.loading) return;
    if (next.controller) {
      try { next.controller.activate(); } catch (error) { failed(next, error); }
      return;
    }
    next.loading = mount(next).catch(error => failed(next, error)).finally(() => { next.loading = null; });
  }

  function dispatch(event, value) {
    try { return current?.controller?.[event]?.(value) === true; }
    catch (error) { failed(current, error); return false; }
  }

  return {
    register, select, has: id => entries.has(id),
    paste: file => dispatch('paste', file), key: event => dispatch('key', event),
    destroy() {
      select(null);
      for (const entry of entries.values()) release(entry);
      entries.clear();
    },
  };
}

async function text(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`插件资源不可用 (${response.status})`);
  return response.text();
}
