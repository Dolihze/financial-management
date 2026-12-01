/**
 * 操作人：写审计、写业务表 device_id 列时使用。
 * 业务表的 device_id 列名保持不变，新数据里存的是 actor.id（最后操作人的用户 id）。
 */
export interface Actor {
  id: string;
  /** 用户名快照：写进审计，用户改名 / 停用后审计仍可读 */
  name: string;
}

/** 系统操作人：seed 脚本、测试、启动时的内置数据初始化等没有登录用户的场景 */
export const SYSTEM_ACTOR: Actor = { id: 'system', name: '系统' };
