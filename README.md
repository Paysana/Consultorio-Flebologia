# Consultorio de Flebología · Dra. Carolina Mendes

Sitio único con dos partes:

- **Pacientes** (`/`): eligen tratamiento, día y horario libre, cargan sus datos y suben el comprobante de la seña. El turno queda como «Pendiente de seña».
- **Profesional** (`/#profesional`): recepción y la doctora entran con contraseña y manejan la agenda, los pacientes, las señas, los avisos por WhatsApp y la configuración.

## Estructura

- `public/index.html`: la página (pacientes + panel profesional).
- `netlify/functions/api.mjs`: el servidor. Guarda los datos en Netlify Blobs.
- `netlify.toml` y `package.json`: configuración de Netlify.

## Publicar (GitHub + Netlify)

1. Creá un repositorio en GitHub y subí todos estos archivos, respetando las carpetas.
2. En Netlify, abrí el proyecto **flebologia-turnos** → *Project configuration* → *Build & deploy* → *Link repository* y elegí ese repositorio.
3. Netlify publica solo con cada cambio que subas a GitHub.

> El arrastre manual de carpetas en Netlify (drag & drop) no sirve para este sitio, porque no instala el servidor.

## Variables de entorno (Netlify → Project configuration → Environment variables)

- `CLAVE_DOCTORA`: contraseña de la doctora.
- `CLAVE_RECEPCION`: contraseña de recepción.
- `SESSION_SECRET`: clave interna para las sesiones (no compartir).

Si cambiás una contraseña, volvé a publicar el sitio (*Deploys → Trigger deploy*) para que tome el cambio.

## Visitantes

El proyecto tiene que ser público: en *Project configuration → Access & security → Visitor access*, desactivá el inicio de sesión del equipo.
