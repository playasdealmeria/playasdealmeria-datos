# Espera compartida de Open-Meteo

El primer HTTP 429 guarda únicamente una fecha de reanudación, calculada a partir de `Retry-After` (segundos o fecha HTTP). Si falta o no es válido, se usa una pausa preventiva de 30 minutos; esa pausa no es una afirmación sobre el límite del proveedor. El trabajo falla y no publica una entrega parcial. Antes de consultar, los siguientes trabajos restauran el estado y, si la espera sigue activa, fallan sin consultar ni renovar `generated_at`.

La caché de Actions comparte el estado entre trabajos de `main`. Es una protección **de mejor esfuerzo**, no almacenamiento duradero: una cancelación antes del guardado, fallo del servicio, expiración o expulsión de la caché puede perder el estado. No cambiar el programador externo ni interpretar una ausencia de caché como prueba de que el proveedor haya levantado la limitación. Para garantía estricta hace falta almacenamiento duradero compartido y control de concurrencia de todos los consumidores de la misma cuota. No se evitan las consultas de otros repositorios.

Durante la pausa permanecen los datos anteriores y su fecha real: el retraso puede ser de varias horas si el servidor así lo indica. No se acorta `Retry-After` para mantener artificialmente la frescura. Las alertas del flujo principal siguen indicando fallo. Opcionalmente, configurar `AEMET_HEALTHCHECK_URL` permite vigilar aparte si `aemet_alerts.ok` es verdadero; sin ese secreto, se conserva el aviso en el registro. Una señal de AEMET desconocida no se interpreta como ausencia de avisos meteorológicos.

Las pruebas usan respuestas simuladas y archivos temporales; no ejecutar manualmente el flujo meteorológico para probar una rama. El job de publicación está limitado a `main`.
