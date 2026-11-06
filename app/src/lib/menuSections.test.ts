import { describe, expect, it } from 'vitest'
import { groupBySection, NO_SECTION, sectionKey } from './menuSections'

type Dish = { name: string; section?: string | null; beverage?: boolean }
const dish = (name: string, section?: string | null, beverage?: boolean): Dish => ({ name, section, beverage })

describe('menu sections', () => {
  it('folds spellings into one section and keys "no section" apart', () => {
    expect(sectionKey('Postres ')).toBe(sectionKey('postres'))
    expect(sectionKey('')).toBe(NO_SECTION)
    expect(sectionKey(null)).toBe(NO_SECTION)
  })

  it('orders food sections, then drinks sections, then no section — rows keep the given order', () => {
    const rows = [
      dish('Vermut', 'Bebidas', true),
      dish('Oreja', 'Tapas'),
      dish('Sin nada', null),
      dish('Caña', 'bebidas', true),
      dish('Burrata', 'Entrantes'),
      dish('Croquetas', 'Tapas'),
      dish('Agua', ''),
    ]
    const groups = groupBySection(rows, (d) => d)
    expect(groups.map((g) => g.name)).toEqual(['Entrantes', 'Tapas', 'Bebidas', null])
    expect(groups.map((g) => g.drinks)).toEqual([false, false, true, false])
    expect(groups[1].rows.map((d) => d.name)).toEqual(['Oreja', 'Croquetas'])
    expect(groups[2].rows.map((d) => d.name)).toEqual(['Vermut', 'Caña'])
    expect(groups[3].rows.map((d) => d.name)).toEqual(['Sin nada', 'Agua'])
  })

  it('a section with one food dish among drinks is a food section', () => {
    const groups = groupBySection([dish('Café', 'Barra', true), dish('Tostada', 'Barra')], (d) => d)
    expect(groups[0].drinks).toBe(false)
  })
})
