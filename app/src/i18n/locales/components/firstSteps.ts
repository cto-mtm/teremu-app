const es = {
  title: 'Tus primeros pasos',
  progress: '{done} de {total} hechos',
  hide: 'Ocultar',
  menu: {
    title: 'Mete tu carta',
    body: 'Desde tu ficha de Google, tu web o una foto de la carta.',
    done: 'Tu carta está dentro',
  },
  scan: {
    title: 'Hazle una foto a tu próximo ticket o factura',
    body: 'El mayorista, el distribuidor, el mercado: una foto cada uno, sin teclear nada.',
    done: 'Primer ticket escaneado',
  },
  approve: {
    title: 'Revísalo y apruébalo',
    body: 'Un toque y tus platos pasan de costo estimado a costo real.',
    done: 'Tus costos ya son reales',
  },
}

// Typed against es: a missing or extra key here is a compile error.
const en: typeof es = {
  title: 'Your first steps',
  progress: '{done} of {total} done',
  hide: 'Hide',
  menu: {
    title: 'Get your menu in',
    body: 'From your Google listing, your website or a photo of your menu.',
    done: 'Your menu is in',
  },
  scan: {
    title: 'Snap your next receipt or invoice',
    body: 'Restaurant Depot, your distributor, the market: one photo each, no typing.',
    done: 'First receipt scanned',
  },
  approve: {
    title: 'Check it and approve',
    body: 'One tap and your dishes go from estimated cost to real cost.',
    done: 'Your costs are real now',
  },
}

export default { es, en }
