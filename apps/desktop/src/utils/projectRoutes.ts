import { PROJECT_AREAS, PROJECT_AREA_KEYS, type ProjectArea } from '@fm/shared';
import { computed } from 'vue';
import { useRoute } from 'vue-router';

/** 区域 → URL 标识（gansu | anhui） */
export const areaKeyOf = (area: ProjectArea) => PROJECT_AREA_KEYS[area];
/** URL 标识 → 区域；不认识的标识返回 undefined */
export const areaOfKey = (key: unknown): ProjectArea | undefined => PROJECT_AREAS.find((a) => PROJECT_AREA_KEYS[a] === key);

/** 项目管理侧边栏的菜单 index：`<区域标识>/<settled|unsettled|archive>`，App.vue 与路由高亮共用 */
export type ProjectMenuKind = 'settled' | 'unsettled' | 'archive';
export const projectMenuIndex = (area: ProjectArea, kind: ProjectMenuKind) => `/projects/${areaKeyOf(area)}/${kind}`;
/** 点击子菜单后实际进入的路由名 */
export const PROJECT_MENU_ROUTE: Record<ProjectMenuKind, string> = {
  settled: 'batches',
  unsettled: 'unsettled-projects',
  archive: 'archive-batches'
};

/**
 * 「正在结算中」与「存档」共用批次 → 合同 → 项目三个页面组件，两边结构完全一致：
 * 存档页由路由 meta.sealed = true 标识，页面整体只读（隐藏所有新增 / 编辑 / 删除 / 上传入口），层级跳转走存档自己的路由名。
 * 只读只是界面层的约束；后端对存档批次同样拒绝一切写操作（409 BATCH_SEALED）。
 *
 * 区域（甘肃电信 / 安徽铁通）由路径参数 areaKey 决定：页面按区域只展示该区域的项目；
 * 层级跳转（params）都要带上 areaKey，用 withArea() 包装即可。
 */
export function useProjectRoutes() {
  const route = useRoute();
  /** 当前是否在存档页（只读） */
  const sealed = computed(() => route.meta.sealed === true);
  /** 当前区域；路径里的标识不合法时回落到默认区域（路由层已限定只会匹配合法标识） */
  const area = computed<ProjectArea>(() => areaOfKey(route.params.areaKey) ?? PROJECT_AREAS[0]);
  const areaKey = computed(() => areaKeyOf(area.value));
  /** 层级路由名：批次列表 / 合同列表 / 项目列表 */
  const names = computed(() =>
    sealed.value
      ? { batches: 'archive-batches', contracts: 'archive-contracts', projects: 'archive-projects' }
      : { batches: 'batches', contracts: 'contracts', projects: 'projects' }
  );
  /** 面包屑里「正在结算中 / 存档」这一级的名称；它前面还有一级区域名（见 areaCrumb） */
  const rootLabel = computed(() => (sealed.value ? '存档' : '正在结算中'));
  /** 面包屑最前面的区域层（不可点击，仅标明当前区域） */
  const areaCrumb = computed(() => ({ label: area.value }));
  /** 给层级跳转的 params 补上当前区域标识 */
  const withArea = <T extends Record<string, string>>(params: T = {} as T) => ({ areaKey: areaKey.value, ...params });
  return { sealed, area, areaKey, names, rootLabel, areaCrumb, withArea };
}
