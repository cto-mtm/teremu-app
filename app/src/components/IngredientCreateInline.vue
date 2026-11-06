<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useKitchenStore } from '../stores/kitchen'
import { useSettingsStore } from '../stores/settings'
import { CATEGORIES, type Category, type Ingredient, type Unit } from '../lib/types'
import AppIcon from './AppIcon.vue'

/**
 * "Crear «…»" under a recipe search with no exact match: one tap opens a
 * name / unit / category row, Crear adds the pantry ingredient and emits
 * it. Shared by the editor's picker (RecipePickerSheet) and the dish
 * page's inline builder (DishRecipeBuilder).
 */
const props = defineProps<{ query: string }>()
const emit = defineEmits<{ created: [ingredient: Ingredient] }>()

const { t } = useI18n()
const kitchen = useKitchenStore()
const settings = useSettingsStore()

const creating = ref(false)
const newName = ref('')
const newUnit = ref<Unit>('kg')
const newCategory = ref<Category>('other')
const newBusy = ref(false)

function start(): void {
  newName.value = props.query
  creating.value = true
}

async function confirm(): Promise<void> {
  newBusy.value = true
  const created = await kitchen.addIngredient(newName.value.trim(), newUnit.value, newCategory.value)
  newBusy.value = false
  if (!created) {
    alert(kitchen.error?.includes('exists') ? t('menu.editor.ingredientExists') : t('menu.editor.ingredientFailed'))
    return
  }
  creating.value = false
  newName.value = ''
  emit('created', created)
}
</script>

<template>
  <div v-if="creating" class="flex flex-wrap items-center gap-2 rounded-xl bg-ember-50 p-2">
    <input v-model="newName" class="input min-w-32 flex-1" :placeholder="t('common.label.ingredientName')" />
    <select v-model="newUnit" class="input w-auto" :aria-label="t('common.label.unit')">
      <option v-for="u in settings.unitChoices" :key="u" :value="u">{{ t('common.unit.' + u) }}</option>
    </select>
    <select v-model="newCategory" class="input w-auto" :aria-label="t('common.filter.allCategories')">
      <option v-for="c in CATEGORIES" :key="c" :value="c">{{ t('common.category.' + c) }}</option>
    </select>
    <button class="btn-herb px-3 py-2 text-xs" :disabled="newBusy || !newName.trim()" @click="confirm">
      {{ newBusy ? t('common.action.saving') : t('menu.editor.createConfirm') }}
    </button>
    <button class="text-xs text-smoke hover:text-ink" @click="creating = false">
      {{ t('common.action.cancel') }}
    </button>
  </div>
  <button
    v-else
    class="w-full rounded-xl border border-dashed border-ember/40 px-3 py-2 text-left text-sm font-medium text-ember-700 hover:bg-ember-50"
    @click="start"
  >
    <AppIcon name="plus" class="icon-inline" /> {{ query ? t('menu.picker.createNamed', { name: query }) : t('menu.picker.createNew') }}
  </button>
</template>
