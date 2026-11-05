// Chart range tabs (RangeTabs.vue, useRange — docs/client-feedback-2026-11-plan.md #9).
const es = {
  aria: 'Periodo de los gráficos',
  tab: {
    w4: '4 semanas',
    w12: '12 semanas',
    quarter: 'Trimestre',
    year: 'Año',
  },
  // What a stat card's number covers ("Gastos · últimas 4 semanas").
  period: {
    w4: 'últimas 4 semanas',
    w12: 'últimas 12 semanas',
    quarter: 'este trimestre',
    year: 'este año',
  },
  pro: 'Pro',
  lockedTitle: 'Trimestre y año, con el plan Pro',
  empty: 'Nada en este periodo.',
  // The history hit the load guard before the range was covered.
  partial: 'Historial incompleto: hay más documentos de los que la app carga de una vez, así que los gráficos de este periodo pueden quedarse cortos.',
}

// Typed against es: a missing or extra key here is a compile error.
const en: typeof es = {
  aria: 'Chart period',
  tab: {
    w4: '4 weeks',
    w12: '12 weeks',
    quarter: 'Quarter',
    year: 'Year',
  },
  period: {
    w4: 'last 4 weeks',
    w12: 'last 12 weeks',
    quarter: 'this quarter',
    year: 'this year',
  },
  pro: 'Pro',
  lockedTitle: 'Quarter and year are on the Pro plan',
  empty: 'Nothing in this period.',
  partial: 'Incomplete history: there are more documents than the app loads at once, so this period’s charts may fall short.',
}

export default { es, en }
