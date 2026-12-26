type Slot<R> = { result: Promise<R | null>; bytes: number; ahead: boolean };

/**
 * 按顺序取结果，同时最多有 width 个在下载或等待取走。
 *
 * 事先不知道每个有多大，只能边下载边计数：load 每收到一段就调用 keep(字节数)，返回 false 时要立即放弃并返回 null。
 * 提前下载的合计最多 budget 字节，超出的那个丢弃，轮到它时再完整下载，所以每个最多重下一次；
 * 正在等的那个不占 budget、不会被丢弃，单个超过 budget 也能取到
 */
export function readAhead<T, R>(items: T[], width: number, budget: number, load: (item: T, keep: (bytes: number) => boolean) => Promise<R | null>) {
  const slots: Array<Slot<R> | null> = [];
  let taken = 0;
  /** 提前下载、还没轮到的字节数 */
  let held = 0;
  let closed = false;

  const start = () => {
    const slot: Slot<R> = { result: Promise.resolve(null), bytes: 0, ahead: true };
    slot.result = load(items[slots.length]!, (bytes) => {
      if (closed || !slot.ahead) return !closed;
      slot.bytes += bytes;
      held += bytes;
      if (held <= budget) return true;
      held -= slot.bytes;
      slot.bytes = 0;
      return false;
    });
    // 错误在取的时候抛出；这里只是避免先失败时成为未处理的拒绝
    slot.result.catch(() => {});
    slots.push(slot);
  };

  return {
    async next(): Promise<R> {
      const at = taken++;
      if (slots.length === at) start();
      const slot = slots[at]!;
      slots[at] = null;
      slot.ahead = false;
      held -= slot.bytes;
      while (slots.length < Math.min(items.length, at + width) && held < budget) start();
      return ((await slot.result) ?? (await load(items[at]!, () => !closed)))!;
    },
    /** 中途退出时停掉在途的下载，等它们结束 */
    async settle() {
      closed = true;
      await Promise.allSettled(slots.slice(taken).map((s) => s?.result));
    },
  };
}
