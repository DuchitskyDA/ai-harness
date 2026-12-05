"""Собранные своды содержат правило туннеля дословно."""

from pathlib import Path

import build_core
import pytest

HARNESS = Path(__file__).resolve().parent
REPO = HARNESS.parent
TUNNEL_HEADING = "## Туннели и установка"
TUNNEL_SECTION = (
    "## Туннели и установка — явное правило владельца\n\n"
    "- Сеть локальной машины не трогай: VPN-клиент и его ядро, адаптеры, маршруты, DNS, прокси, брандмауэр."
    " Запуск Docker (Desktop, Colima, контейнеры) разрешён: его сеть в другом диапазоне и туннель не задевает.\n"
    "- Ничего не устанавливай на компьютер владельца без его явного «да». Если устанавливаемое после «да» "
    "может хоть как-то задеть туннель — сеть, адаптеры, маршруты, DNS, сертификаты, прокси, перезагрузку, — "
    "скажи об этом до установки."
)


def section(text, heading):
    """Раздел от заголовка до следующего «\\n## » (или конца), без хвостовых пробелов."""
    start = text.index(heading)
    end = text.find("\n## ", start + 1)
    return (text[start:] if end < 0 else text[start:end]).rstrip()


def test_output_style_is_not_shipped():
    assert sorted((REPO / "claude" / "output-styles").rglob("*.md")) == []


@pytest.mark.parametrize("runtime,vendor", [("claude", "anthropic"), ("codex", "openai"), ("antigravity", "google")])
def test_tunnel_section_verbatim(runtime, vendor):
    assert section(build_core.digest(runtime, vendor), TUNNEL_HEADING) == TUNNEL_SECTION


def test_antigravity_digest_omits_empty_google_model_section():
    assert "## Модель" not in build_core.digest("antigravity", "google").splitlines()
