const es = {
  title: 'Bienvenido a Teremu',
  subtitle: 'Hazle una foto a tus tickets y facturas, y descubre cuánto te cuesta de verdad cada plato.',
  // Arriving from the owner-invite email (`/login?invite=owner`): a
  // restaurant was opened for this person and waits for that address.
  ownerInvite: 'Tu restaurante ya está creado. Entra con el correo en el que recibiste la invitación y será tuyo.',
  google: 'Continuar con Google',
  signOut: 'Salir',
  error: 'No se pudo iniciar sesión — inténtalo de nuevo.',
  // Email + password (admin-created accounts: test credentials, people
  // without Google). No sign-up in the app.
  or: 'o',
  withEmail: 'Entrar con correo y contraseña',
  email: 'Correo electrónico',
  password: 'Contraseña',
  submit: 'Entrar',
  back: 'Volver',
  errorCredentials: 'Correo o contraseña incorrectos.',
  errorTooMany: 'Demasiados intentos. Espera un momento y vuelve a probar.',
}

// Typed against es: a missing or extra key here is a compile error.
const en: typeof es = {
  title: 'Welcome to Teremu',
  subtitle: 'Snap your receipts and invoices, and see what every dish really costs you.',
  ownerInvite: 'Your restaurant is already set up. Sign in with the email address the invitation was sent to and it is yours.',
  google: 'Continue with Google',
  signOut: 'Sign out',
  error: "Couldn't sign in — try again.",
  or: 'or',
  withEmail: 'Sign in with email and password',
  email: 'Email',
  password: 'Password',
  submit: 'Sign in',
  back: 'Back',
  errorCredentials: 'Wrong email or password.',
  errorTooMany: 'Too many attempts. Wait a moment and try again.',
}

export default { es, en }
