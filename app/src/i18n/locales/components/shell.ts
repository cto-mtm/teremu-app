const es = {
  tab: {
    pulse: 'Panel',
    scan: 'Escanear',
    triage: 'Revisar',
    menu: 'Menú',
    pantry: 'Despensa',
    vendors: 'Proveedores',
  },
  settings: 'Ajustes',
  openNav: 'Abrir navegación',
  closeNav: 'Cerrar navegación',
  launcher: {
    open: 'Abrir menú',
    close: 'Cerrar menú',
    title: '¿Qué quieres hacer?',
    scan: 'Escanear',
    scanHint: 'Toma fotos de facturas',
    upload: 'Subir archivo',
    uploadHint: 'Sube una imagen de factura',
    uploading: 'Subiendo…',
    uploadFailed: 'No se pudo subir el archivo.',
    uploadInvalid: 'Elige una imagen (JPG o PNG).',
  },
  // The app-wide notice slot (AppNotice, lib/appNotice.ts).
  notice: {
    pos: {
      // "Square: 2 productos y 1 sección por confirmar"
      title: '{provider}: {what} por confirmar',
      products: '{n} producto | {n} productos',
      sections: '{n} sección | {n} secciones',
      both: '{products} y {sections}',
      body: 'Deciden a qué plato va cada venta de {provider}.',
      review: 'Revisar',
      later: 'Más tarde',
    },
    // "Tomate, Aceite y 2 más se acaban pronto" (lib/lowStock.ts)
    lowStock: {
      title: '{names} se acaba pronto | {names} se acaban pronto',
      more: '{names} y {n} más',
      body: 'Según lo que vendes, te quedan pocos días. Pide antes de quedarte sin stock.',
      open: 'Ver lista de compra',
      done: 'Ya lo pedí',
      later: 'Más tarde',
    },
  },
}

// Typed against es: a missing or extra key here is a compile error.
const en: typeof es = {
  tab: {
    pulse: 'Dashboard',
    scan: 'Scan',
    triage: 'Review',
    menu: 'Menu',
    pantry: 'Pantry',
    vendors: 'Vendors',
  },
  settings: 'Settings',
  openNav: 'Open navigation',
  closeNav: 'Close navigation',
  launcher: {
    open: 'Open menu',
    close: 'Close menu',
    title: 'What would you like to do?',
    scan: 'Scan',
    scanHint: 'Snap invoice photos',
    upload: 'Upload file',
    uploadHint: 'Upload an invoice image',
    uploading: 'Uploading…',
    uploadFailed: 'Could not upload the file.',
    uploadInvalid: 'Choose an image (JPG or PNG).',
  },
  notice: {
    pos: {
      title: '{provider}: {what} to confirm',
      products: '{n} product | {n} products',
      sections: '{n} section | {n} sections',
      both: '{products} and {sections}',
      body: 'They decide which dish each {provider} sale counts toward.',
      review: 'Review',
      later: 'Later',
    },
    lowStock: {
      title: '{names} is running low | {names} are running low',
      more: '{names} and {n} more',
      body: 'At your current sales you have only a few days left. Order before you run out.',
      open: 'See shopping list',
      done: 'Already ordered',
      later: 'Later',
    },
  },
}

export default { es, en }
