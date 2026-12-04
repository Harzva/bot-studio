<script setup>
const props = defineProps({
  tabs: { type: Array, required: true },
  label: { type: String, required: true },
  scope: { type: String, required: true },
})
const selected = defineModel({ type: String, required: true })

function move(event, index) {
  const last = props.tabs.length - 1
  const destination = {
    ArrowLeft: index === 0 ? last : index - 1,
    ArrowRight: index === last ? 0 : index + 1,
    Home: 0,
    End: last,
  }[event.key]
  if (destination === undefined) return
  event.preventDefault()
  selected.value = props.tabs[destination].id
  event.currentTarget.parentElement.querySelectorAll('button')[destination].focus()
}
</script>

<template>
  <div class="choice-tabs" role="tablist" :aria-label="label">
    <button
      v-for="(tab, index) in tabs"
      :id="scope + '-tab-' + tab.id"
      :key="tab.id"
      type="button"
      role="tab"
      :tabindex="selected === tab.id ? 0 : -1"
      :aria-selected="selected === tab.id"
      :data-morph-stage="scope === 'sidebar' ? tab.id : undefined"
      :data-scenario="scope === 'scenarios' ? tab.id : undefined"
      @click="selected = tab.id"
      @keydown="move($event, index)"
    >{{ tab.label }}</button>
  </div>
  <section
    :id="scope + '-panel'"
    role="tabpanel"
    :aria-labelledby="scope + '-tab-' + selected"
    :tabindex="scope === 'sidebar' ? 0 : undefined"
  >
    <slot :selected="selected" />
  </section>
</template>

<style scoped>
.choice-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: .15rem .8rem;
  margin-block-end: 1rem;
  border-block-end: 1px solid var(--rule);
}
.choice-tabs button {
  min-height: 42px;
  padding: .35rem .35rem .45rem;
  border-block-end: 3px solid transparent;
  color: var(--muted);
  text-align: left;
  font-size: .875rem;
  font-weight: 650;
}
.choice-tabs button:hover, .choice-tabs button[aria-selected="true"] { color: var(--accent); }
.choice-tabs button[aria-selected="true"] { border-block-end-color: currentColor; }
</style>
