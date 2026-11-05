const es = {
  cta: 'Ver planes',
  dismiss: 'Descartar aviso',
  locked: 'Esperando tu plan',
  more: 'y {n} más',
  // Under the title, by reason: what the next plan does ({plan} = its name)…
  upsell: {
    scan_limit: 'Mejora tu plan para seguir escaneando este mes.',
    email_quota: 'Con {plan} entran hoy.',
    history: 'Con {plan} ves el trimestre y el año completos. Mientras tanto, los gráficos muestran las últimas 12 semanas.',
  },
  // …and on the top plan, with nothing to sell, what happens next.
  top: {
    scan_limit: '',
    email_quota: 'Llegaste al límite de documentos de tu plan este mes. Entran solas el mes que viene.',
    history: '',
  },
}

// Typed against es: a missing or extra key here is a compile error.
const en: typeof es = {
  cta: 'See plans',
  dismiss: 'Dismiss notice',
  locked: 'Waiting for your plan',
  more: 'and {n} more',
  upsell: {
    scan_limit: 'Upgrade your plan to keep scanning this month.',
    email_quota: 'With {plan} they come in today.',
    history: 'With {plan} you see the whole quarter and year. Meanwhile the charts show the last 12 weeks.',
  },
  top: {
    scan_limit: '',
    email_quota: 'You reached your plan’s document limit this month. They come in on their own next month.',
    history: '',
  },
}

export default { es, en }
