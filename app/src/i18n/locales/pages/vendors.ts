const es = {
  title: 'Proveedores',
  empty: 'Aprueba facturas escaneadas y tus proveedores aparecerán aquí automáticamente, con su gasto e ingredientes.',
  receipts: '{n} factura | {n} facturas',
  lastDelivery: 'última entrega {date}',
  totalSpend: 'Gasto total',
  detail: {
    notFound: 'Proveedor no encontrado.',
    trendTitle: 'Gasto',
    receiptsTitle: 'Facturas',
    items: '{n} artículo | {n} artículos',
    ingredientsTitle: 'Ingredientes suministrados',
    lastPaid: 'último precio {price} por {unit}',
    expensesTitle: 'Gastos',
    contactTitle: 'Contacto para pedidos',
    contactEmail: 'Correo de pedidos',
    contactPhone: 'WhatsApp (+52…)',
    contactSaved: 'Guardado ✓',
    taxIdLooksWrong: 'este {label} no parece válido',
    taxIdConflict: 'Otra factura de este proveedor trae el {label} {taxId}.',
    taxIdConflictOpen: 'Ver factura',
    taxIdShared: '{vendor} tiene el mismo {label}: puede ser el mismo proveedor.',
  },
}

// Typed against es: a missing or extra key here is a compile error.
const en: typeof es = {
  title: 'Vendors',
  empty: 'Approve scanned invoices and your vendors appear here automatically, with spend and ingredients.',
  receipts: '{n} invoice | {n} invoices',
  lastDelivery: 'last delivery {date}',
  totalSpend: 'Total spend',
  detail: {
    notFound: 'Vendor not found.',
    trendTitle: 'Spend',
    receiptsTitle: 'Invoices',
    items: '{n} item | {n} items',
    ingredientsTitle: 'Ingredients supplied',
    lastPaid: 'last paid {price} per {unit}',
    expensesTitle: 'Expenses',
    contactTitle: 'Ordering contact',
    contactEmail: 'Ordering email',
    contactPhone: 'WhatsApp (+52…)',
    contactSaved: 'Saved ✓',
    taxIdLooksWrong: "this {label} doesn't look right",
    taxIdConflict: 'Another invoice from this vendor shows {label} {taxId}.',
    taxIdConflictOpen: 'Open invoice',
    taxIdShared: '{vendor} has the same {label}: it may be the same vendor.',
  },
}

export default { es, en }
