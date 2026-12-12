# Aparcao

Demo de aparcamiento regulado en Zaragoza. El mapa, las tarifas, el saldo y las sesiones son ficticios. El proveedor local `sandbox-ops` permite probar el ciclo de aparcamiento sin backend, credenciales ni pagos reales.

## Preparar el entorno

Usa Node.js 22.18.0 y pnpm 11.28.4 (versiones probadas). Ejecuta los comandos desde la raíz del repositorio. Si usas Corepack, puedes activar pnpm con `corepack enable`. El campo `packageManager` de [package.json](package.json) fija la versión.

```sh
pnpm install --frozen-lockfile
```

## Ejecutar el SDK sin servidor

Con las dependencias instaladas basta con Node.js y pnpm. No necesitas Metro, emulador ni conexión a un proveedor de aparcamiento.

```sh
pnpm --filter @aparcao/parking-sdk test
pnpm --filter @aparcao/provider-sandbox test tests/orchestrator-sandbox.test.ts
```

El primer comando prueba el núcleo del SDK. El segundo ejecuta [tres escenarios de integración](packages/parking-providers/sandbox/tests/orchestrator-sandbox.test.ts) con Vitest. Busca `3 passed` en la línea de pruebas.

1. Consulta las opciones de la zona ESRO, inicia una sesión, la amplía y calcula el reembolso antes de parar. Comprueba el saldo y el recibo.
2. Simula pérdidas de respuesta antes y después de ejecutar operaciones y comprueba la recuperación sin repetir confirmaciones.
3. Comprueba los rechazos por saldo insuficiente y cambio de precio.

Para experimentar, empieza por `setupSandboxClient` en ese archivo. Registra los proveedores de mapa y operaciones, crea el cliente en modo `demo` y le pasa un reloj controlable y un almacén en memoria. Puedes variar el saldo inicial en céntimos o avanzar el reloj sin esperar en tiempo real.

## Arrancar la app móvil

La app usa Expo SDK 58 con un cliente de desarrollo propio. Elige una plataforma para compilar e instalar la app y arrancar Metro.

### Primera instalación en Android

1. Instala JDK 17 y Android Studio. En **SDK Manager**, instala Android SDK Platform 37, Build-Tools 37.0.0 y Platform-Tools. Para usar un emulador, instala también Android Emulator y crea un dispositivo virtual en **Device Manager**.
2. En las variables de entorno de tu sistema o en el perfil de tu shell, asigna a `JAVA_HOME` la carpeta raíz del JDK y a `ANDROID_HOME` la ruta que muestra **Android SDK Location**. Añade al `PATH` las carpetas `bin` del JDK y `platform-tools` del SDK. En Windows, las entradas son `%JAVA_HOME%\bin` y `%ANDROID_HOME%\platform-tools`.
3. Abre otra terminal en la raíz del repositorio. Inicia el emulador o conecta un dispositivo con depuración USB y autoriza el equipo. Ejecuta `adb devices` y comprueba que aparece con estado `device`.
4. Ejecuta `pnpm --filter @aparcao/mobile android`.

### Primera instalación en iOS

En macOS, instala Xcode, un simulador de iOS y CocoaPods. Ejecuta `pnpm --filter @aparcao/mobile ios`.

### Volver a abrir la demo

Si ya tienes instalada la compilación de desarrollo y Metro está parado, ejecuta:

```sh
pnpm mobile:dev
```

Abre Aparcao en el emulador o simulador y selecciona el servidor de Metro. En un dispositivo físico en la misma red, puedes escanear el QR de la terminal con el cliente de desarrollo. Este flujo requiere el cliente de Aparcao en lugar de Expo Go. Vuelve a compilar si cambian las dependencias nativas.

En una instalación limpia, comprueba el aviso de simulación y el saldo inicial de 15 €. En ESRO, ajusta la duración con **− / +**, pulsa **Aparcar ahora** y prueba **Ampliar** y **Parar**. Revisa el reembolso antes de confirmar. En móvil, SQLite conserva el estado entre arranques.

Expo puede generar `expo-env.d.ts` y actualizar `.gitignore` y `tsconfig.json` en `apps/mobile` al arrancar. Revisa esos cambios locales antes de preparar un commit.

Si cambias un plugin de configuración de Expo, regenera el proyecto nativo antes de repetir el comando de compilación. **Guarda antes cualquier cambio manual** porque `--clean` sustituye el directorio generado de la plataforma elegida. Para Android, ejecuta `pnpm --filter @aparcao/mobile exec expo prebuild --clean --platform android`. Para iOS, sustituye `android` por `ios` en macOS.

## Arquitectura

El [entorno de la demo](apps/mobile/src/runtime/demo-runtime.ts) conecta la interfaz con el SDK. Registra los proveedores, configura el almacenamiento y llama a `recoverPendingOperations()` al iniciar.

| Directorio | Responsabilidad |
| --- | --- |
| [apps/mobile](apps/mobile) | Navegación con Expo Router, pantalla de mapa y controlador de aparcamiento. |
| [packages/ui](packages/ui) | Componentes visuales, proyección del mapa y formatos de precio y duración. |
| [packages/parking-sdk](packages/parking-sdk) | Contratos TypeScript y Zod, selección del proveedor y orquestación de operaciones. El núcleo recibe sus dependencias por interfaces y es independiente de React, Expo y Node.js. |
| [packages/parking-providers/sandbox](packages/parking-providers/sandbox) | Proveedores locales de mapa y operaciones con datos simulados de Zaragoza. |
| [packages/sdk-react-native](packages/sdk-react-native) | Adaptadores de SQLite y almacenamiento seguro para el entorno nativo. |
| [packages/provider-testkit](packages/provider-testkit) | Pruebas de conformidad reutilizables para proveedores. |

El SDK separa la preparación de una operación (`prepare`) de su confirmación (`confirm`). Guarda la intención antes de confirmar. Si se pierde la respuesta, el SDK consulta al proveedor para reconciliar el resultado e indica si es seguro reintentar (`safeToRetry`). Los detalles están en [ADR-001](docs/adr/ADR-001-sdk-client-first-and-hybrid-strategy.md) y [ADR-002](docs/adr/ADR-002-prepare-confirm-flows-and-ports.md).

## Verificar el proyecto

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm --filter @aparcao/mobile exec expo config --type public
pnpm --filter @aparcao/mobile exec expo install --check
```
