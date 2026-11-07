const es = {
  tab: {
    pulse: 'Panel',
    scan: 'Escanear',
    triage: 'Triaje',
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
  },
}

// Typed against es: a missing or extra key here is a compile error.
const en: typeof es = {
  tab: {
    pulse: 'Dashboard',
    scan: 'Scan',
    triage: 'Triage',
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
  },
}

export default { es, en }
