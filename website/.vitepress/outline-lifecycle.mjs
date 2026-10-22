import { createHash } from 'node:crypto'

// VitePress 1.6.4 leaves a delayed outline scroll callback queued after the
// documentation layout unmounts. Ignore stale work before touching its refs.
// Transform only the pinned upstream module; never edit shared node_modules.
const upstreamSha = 'c0261791a34e8175a72e1474116252b288f7bd450b2183dc7a11e07677ba4b35'
export function outlineLifecycleGuard() {
  return {
    name: 'openbot-outline-lifecycle',
    enforce: 'pre',
    transform(code, id) {
      if (!id.split('?')[0].replaceAll('\\', '/').endsWith('/vitepress/dist/client/theme-default/composables/outline.js')) return
      if (createHash('sha256').update(code).digest('hex') !== upstreamSha) {
        throw new Error('VitePress outline changed: review its lifecycle guard before building')
      }
      return {
        code: code
          .replace('    const onScroll = throttleAndDebounce(setActiveLink, 100);', '    let outlineMounted = false;\n    const onScroll = throttleAndDebounce(setActiveLink, 100);')
          .replace('    onMounted(() => {\n        requestAnimationFrame(setActiveLink);', '    onMounted(() => {\n        outlineMounted = true;\n        requestAnimationFrame(setActiveLink);')
          .replace("    onUnmounted(() => {\n        window.removeEventListener('scroll', onScroll);", "    onUnmounted(() => {\n        outlineMounted = false;\n        window.removeEventListener('scroll', onScroll);")
          .replace('    function setActiveLink() {', '    function setActiveLink() {\n        if (!outlineMounted || !container.value || !marker.value) return;')
          .replace('    function activateLink(hash) {', '    function activateLink(hash) {\n        if (!outlineMounted || !container.value || !marker.value) return;'),
        map: null,
      }
    },
  }
}
