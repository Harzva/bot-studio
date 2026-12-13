// Fixed in-bundle dictionaries: never read preferences, environment, or load remote translations.
import { EN } from '../upstream/shared/locales/en';
let current = 'zh-CN';
const ZH: Readonly<Record<string, string>> = {
  'Recepção': '前台', 'Banheiros': '洗手间', 'Copa': '茶水间', 'Lounge': '休息区',
  'Responder no terminal': '等待回复', 'Esperando o dono': '等待伙伴', 'visitante': '访客',
  'resultado': '结果', 'Entregando: {0}': '交付：{0}', 'Chegou ao escritório': '来到办公室',
  '1 tarefa já concluída': '已完成 1 项任务', '{0} tarefas já concluídas': '已完成 {0} 项任务',
  'Tarefa concluída: {0}': '任务完成：{0}',
};
export function initializeLocale(locale = 'zh-CN'): string { current = locale === 'en' ? 'en' : 'zh-CN'; return current; }
export const setLocale = initializeLocale;
export function getLocale(): string { return current; }
export function intlLocale(): string { return current === 'en' ? 'en-US' : 'zh-CN'; }
export function tr(source: string, args?: readonly unknown[]): string {
  const translated = (current === 'zh-CN' ? ZH[source] : undefined) || EN[source] || source;
  return args?.length ? translated.replace(/\{(\d+)\}/g, (match, index) => Number(index) < args.length ? String(args[Number(index)]) : match) : translated;
}
