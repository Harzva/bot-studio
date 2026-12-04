<script setup>
import { computed } from 'vue'
import { withBase } from 'vitepress'
import sizesByName from './image-sizes.json'

const props = defineProps({ name: { type: String, required: true }, alt: { type: String, required: true }, priority: Boolean })
const dimensions = computed(() => sizesByName[props.name])
const src = computed(() => withBase('/editorial/' + props.name + '.webp'))
</script>

<template>
  <img
    :src="src"
    :alt="alt"
    :width="dimensions[0]"
    :height="dimensions[1]"
    :loading="priority ? 'eager' : 'lazy'"
    :fetchpriority="priority ? 'high' : undefined"
    decoding="async"
  >
</template>
