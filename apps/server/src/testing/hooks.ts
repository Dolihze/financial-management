/**
 * 测试用竞态放大钩子。
 *
 * 并发 bug（检查之后、写入之前被别人插队）只有在两个请求恰好交错时才会触发，普通测试跑得太快，
 * 去掉锁以后多数情况下也「碰巧」通过，证明不了锁真的在起作用。
 * 这里提供一个只在测试里启用的延迟点：业务代码在「已做完检查、马上要写入」的关键位置调用 raceWindow()，
 * 生产环境（没有设置钩子）下它是一个空操作；测试把它设为 sleep，人为拉长窗口，让竞态必然发生，
 * 这样「去掉锁 -> 测试变红」才成立。
 */
let delayMs = 0;

/** 仅测试使用：设置竞态窗口的长度（毫秒）；0 = 关闭 */
export function setRaceWindow(ms: number): void {
  delayMs = ms;
}

/** 在「检查已通过、写入尚未发生」的位置调用；生产环境下什么也不做 */
export async function raceWindow(): Promise<void> {
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
}
