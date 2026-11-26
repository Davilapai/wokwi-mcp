# WowkiMCP

Servidor **Model Context Protocol (MCP)** en TypeScript/Node.js para crear, editar, cablear, validar y visualizar circuitos electrónicos directamente en [wokwi.com](https://wokwi.com) mediante **Playwright** y el catálogo oficial **`@wokwi/diagram-lint`** (146+ componentes y placas).

## Requisitos

- Node.js 20+
- Chromium / Chrome / Brave instalado localmente (o binario en `~/.cache/ms-playwright/`)

## Instalación y compilación

```bash
npm install
npm run build
```

## Configuración en tu cliente MCP

Agrega esta entrada en el archivo `mcp_config.json` de tu cliente (Antigravity, Claude Desktop, Cursor, etc.):

```json
{
  "mcpServers": {
    "wokwi-circuits": {
      "command": "node",
      "args": ["/ruta/a/wokwi-mcp/dist/index.js"],
      "env": {
        "WOKWI_HEADLESS": "false"
      }
    }
  }
}
```

### Variables de entorno

| Variable | Por defecto | Descripción |
|---|---|---|
| `WOKWI_HEADLESS` | `false` | Usa `1` o `true` para ejecutar Chromium sin ventana visible |
| `WOKWI_CHROME_PATH` | auto-detectado | Ruta manual al ejecutable de Chromium/Chrome |
| `WOKWI_PROFILE_DIR` | `~/.wokwi-mcp/profile` | Perfil persistente de Chromium (conserva sesión si inicias sesión en Wokwi) |

## Herramientas MCP (15)

- **Catálogo y validación (offline)**: `wokwi_list_parts`, `wokwi_get_part_info`, `wokwi_validate_diagram`
- **Proyecto en `wokwi.com`**: `wokwi_open_project`, `wokwi_get_circuit`, `wokwi_screenshot`, `wokwi_save_project`
- **Creación y edición de circuitos**: `wokwi_build_circuit`, `wokwi_add_part`, `wokwi_update_part`, `wokwi_remove_part`, `wokwi_connect_pins`, `wokwi_disconnect_pins`
- **Archivos del proyecto**: `wokwi_set_file`, `wokwi_get_file` (`sketch.ino`, `main.py`, `libraries.txt`, `.h`, `.cpp`, `diagram.json`)

## Verificación

```bash
npm test
```
