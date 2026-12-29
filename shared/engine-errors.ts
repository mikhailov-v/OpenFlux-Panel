/**
 * Why an engine operation failed, as the owner sees it. The server sends the code (API errors
 * and job progress) and both sides take the text from here.
 */
export const engineErrorMessages = {
  build_failed:
    'Локальная сборка не удалась. Проверьте журнал openflux-engine-builder@*.service. Текущая версия сохранена.',
  builder_unavailable:
    'Сборка не началась: служба сборки не отвечает. Её добавляет установщик панели. На устройстве проверьте службу openflux-engine-builder.socket.',
  build_space: 'Для сборки нужно не менее 2 ГиБ свободного места в /var/tmp.',
  experimental_changed: 'Сборка или список нод изменились. Проверьте обновления и подтвердите заново.',
  experimental_cleanup:
    'Замена прервана. Проверьте состояние нод перед повтором. Часть нод могла быть остановлена или удалена.',
  unsupported_platform: 'OpenFlux поддерживается только на Linux arm64 и amd64.',
  invalid_version: 'Укажите стабильную версию, например v0.17.1.',
  engine_missing: 'Эта версия OpenFlux не установлена. Установите её на странице «Устройство».',
  engine_damaged: 'Файлы движка повреждены или изменены. Установите версию заново.',
  engine_busy: 'Движок занят другой операцией. Дождитесь её окончания.',
  no_previous_engine: 'Предыдущая версия движка не выбрана.',
  disk_space: 'Для установки нужно не меньше 512 МБ свободного места.',
  download_failed: 'Не удалось скачать выпуск OpenFlux. Проверьте интернет; текущая версия не изменилась.',
  version_unverified: 'Эта версия OpenFlux не проверена для работы с панелью.',
  checksum_mismatch: 'Скачанный файл не совпадает с проверенным выпуском; текущая версия не изменилась.',
  engine_failed: 'Не удалось установить движок; текущая версия не изменилась.',
} as const;

export type EngineErrorCode = keyof typeof engineErrorMessages;
