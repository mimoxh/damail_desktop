export type ThreadOrder = 'asc' | 'desc';

/** 接口始终按时间正序返回，倒序只在展示层反转；返回副本，不改接口缓存里的原数组。 */
export function orderMessages<T>(messages: readonly T[], order: ThreadOrder): T[] {
  return order === 'desc' ? [...messages].reverse() : [...messages];
}
