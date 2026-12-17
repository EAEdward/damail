import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';

const MOBILE_QUERY = '(max-width: 767.98px)';
const TABLET_QUERY = '(min-width: 768px) and (max-width: 991.98px)';

/**
 * 订阅 CSS 媒体查询；首次渲染即同步返回匹配结果，避免像 Grid.useBreakpoint 那样先按桌面渲染一帧再跳。
 */
export function useMediaQuery(query: string) {
  const subscribe = useCallback(
    (cb: () => void) => {
      const mq = window.matchMedia(query);
      mq.addEventListener('change', cb);
      return () => mq.removeEventListener('change', cb);
    },
    [query],
  );
  const getSnapshot = useCallback(() => window.matchMedia(query).matches, [query]);
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/** 手机布局（宽度 < 768px）：图标栏和菜单面板收进左侧抽屉，底部显示标签栏，内容区铺满屏幕 */
export function useIsMobile() {
  return useMediaQuery(MOBILE_QUERY);
}

/** 平板 / 窄桌面（768px – 991px）：左侧菜单展开时改为浮层覆盖在内容区上方，不挤压邮件列表和正文 */
export function useIsTablet() {
  return useMediaQuery(TABLET_QUERY);
}

/** 触屏设备（没有鼠标悬停）：拖选、右键这类提示没意义 */
export const isTouchDevice = () => typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches;

/** 手机布局下打开左侧导航抽屉；桌面布局下为 null */
export const MobileNavContext = createContext<{ openNav: () => void } | null>(null);

export const useMobileNav = () => useContext(MobileNavContext);
