# Cartera UUM · Dashboard

**Versión: 1.0.0 (v1 — base oficial del proyecto)**

Este es el punto de partida oficial del proyecto. Cualquier cambio futuro debe
hacerse a partir de estos archivos.

## Archivos del proyecto

Deben vivir siempre **juntos, en la misma carpeta** (las rutas son relativas):

| Archivo         | Contenido                                                   |
|-----------------|--------------------------------------------------------------|
| `index.html`    | Estructura de la página (topbar, overlay de login, dashboard) |
| `styles.css`    | Todos los estilos (modo claro/oscuro, layout, componentes)   |
| `app.js`        | Toda la lógica: fetch de datos, filtros, gráficos, tabla, financiamiento, sesión, tema |
| `logo.png`      | Logo de UUM (favicon y marca en la topbar/login)              |

El **Apps Script** (`Codigo.gs`, ligado a la hoja de Google Sheets) vive aparte,
en el proyecto de Apps Script de la hoja de cálculo. No se modificó en esta v1:
ya estaba correcto y coincide con la estructura real de la hoja
("Data", encabezados en fila 2, datos desde fila 3, columna B en adelante).

## Cómo se conecta

1. Se abre `index.html` (localmente o desde donde esté hospedado).
2. Se ingresa la URL del Web App de Apps Script (`.../exec`) y el token
   (definido en la constante `TOKEN` del `Codigo.gs`).
3. El dashboard se actualiza solo cada 60 segundos; también se puede
   actualizar manualmente o pausar la actualización automática.
4. La sesión (URL + token) se guarda en `sessionStorage`, así que sobrevive
   a recargar la página, pero no a cerrar sesión ("Cerrar sesión" la borra).

## Qué cambió respecto al archivo original (para referencia)

- Se separó el HTML original (un solo archivo de 210 KB) en `index.html` +
  `styles.css` + `app.js`.
- Se quitó el logo que venía duplicado en base64 dentro del HTML (dos copias
  de ~55 KB cada una); ahora ambos usos apuntan a `logo.png`.
- Se quitó CSS sin uso (`.kpi-grid-4`, `.icon-btn`).
- Se quitó el parámetro `sheet` y la variable `paramName` del estado de la
  app: nunca tenían un valor distinto del que ya traían por defecto (no hay
  UI para cambiarlos), así que no cumplían ninguna función real.
- No se tocó ninguna funcionalidad: filtros, gráficos, cálculo de
  financiamiento, tabla de amortización, exportar a PDF, modo claro/oscuro,
  auto-actualización, sesión persistente, etc. quedan exactamente igual.

## Siguientes versiones

Para futuras versiones (v1.1, v2, etc.), lo ideal es:
- Anotar aquí qué cambió y por qué.
- Subir el número de versión en el comentario de encabezado de
  `index.html`, `styles.css` y `app.js`.
