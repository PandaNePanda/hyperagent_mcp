# Hyperagent cookies example

Скопируйте реальные строки из Chrome DevTools в `cookies.md` как TSV-таблицу. Не используйте значения-заглушки ниже для авторизации.

```text
Name	Value	Domain	Path	Expires / Max-Age	Size	HttpOnly	Secure	SameSite	Priority	Partition Key	Cross Site
REPLACE_WITH_COOKIE_NAME	REPLACE_WITH_COOKIE_VALUE	.hyperagent.com	/	Session	0	true	true	Lax	Medium	-	false
```

Файл с настоящими значениями должен называться `cookies.md` либо передаваться через `HYPERAGENT_COOKIES_FILE`. Никогда не коммитьте настоящий cookie-файл.
