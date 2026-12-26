import { useSyncExternalStore } from 'react';

/** 一个存在本机的枚举选项：读写 localStorage、应用到页面、通知订阅者 */
export function createPref<T extends string>(key: string, values: readonly T[], fallback: T, apply?: (v: T) => void) {
  const read = (): T => {
    try {
      const v = localStorage.getItem(key);
      return values.includes(v as T) ? (v as T) : fallback;
    } catch {
      return fallback;
    }
  };
  let value = read();
  const subs = new Set<() => void>();
  const run = () => {
    apply?.(value);
    subs.forEach((l) => l());
  };
  run();
  window.addEventListener('storage', (e) => {
    if (e.key !== key) return;
    value = read();
    run();
  });
  return {
    set(next: T) {
      value = next;
      try {
        if (next === fallback) localStorage.removeItem(key);
        else localStorage.setItem(key, next);
      } catch {
        // 无痕模式存不了，只在本次打开期间生效
      }
      run();
    },
    use: () =>
      useSyncExternalStore(
        (cb) => (subs.add(cb), () => subs.delete(cb)),
        () => value,
      ),
  };
}
