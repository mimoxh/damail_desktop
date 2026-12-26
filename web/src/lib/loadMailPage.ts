/** 邮件页单独放一个加载函数：路由按需加载它，外层布局空闲时预加载它 */
export const loadMailPage = () => import('../pages/MailPage');
export const preloadMailPage = () => void loadMailPage().catch(() => {});
