import { ref } from 'vue'

/** The phone nav drawer's open state: AppShell renders the drawer, and
 * PageNavButton (beside each page title on phones) opens it. */
const navOpen = ref(false)

export function useNavDrawer() {
  return { navOpen }
}
