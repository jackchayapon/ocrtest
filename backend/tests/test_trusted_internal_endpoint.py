"""Operator-approved internal OCR endpoint (EXTERNAL_OCR_TRUSTED_ENDPOINTS).

Requests go through the real ExternalClient -> httpx -> httpcore path. Only DNS (getaddrinfo) and the
TCP socket are replaced; the fake stream records the TLS parameters httpcore passes to start_tls.
"""
import asyncio
import ipaddress
import ssl

import httpcore
import pytest
from httpcore._backends.auto import AutoBackend
from pydantic import ValidationError

from app.core.config import Settings, trusted_internal_endpoints
from app.integrations.external_ocr import ExternalClient, PinnedBackend, Provider
from app.integrations.model_gateway import GatewayError

HOST = "websolution.cdgs.co.th"
URL = f"https://{HOST}/paddle/api/v1/openthai-text"
IP = "10.254.41.150"
APPROVED = f"{URL}={IP}/32"


class Stream:
    def __init__(self, seen):
        self.seen = seen

    async def start_tls(self, ssl_context, server_hostname=None, timeout=None):
        self.seen.update(sni=server_hostname, verify=ssl_context.verify_mode, check_hostname=ssl_context.check_hostname)
        raise httpcore.ConnectError("test stops after the TLS parameters are known")

    async def aclose(self):
        pass


@pytest.fixture
def network(monkeypatch):
    """answers[host] = DNS answers; connected = IPs a socket was opened to; seen = TLS parameters."""
    state = {"answers": {}, "connected": [], "seen": {}}

    async def getaddrinfo(self, host, port, *args, **kwargs):
        return [(None, None, None, None, (address, port)) for address in state["answers"].get(host, [])]

    async def connect_tcp(self, host, port, *args, **kwargs):
        state["connected"].append(host)
        return Stream(state["seen"])

    monkeypatch.setattr(asyncio.base_events.BaseEventLoop, "getaddrinfo", getaddrinfo)
    monkeypatch.setattr(AutoBackend, "connect_tcp", connect_tcp)
    return state


def call(settings, endpoint, readiness=None, png=b"png"):
    provider = Provider(name="OpenThai", endpoint=endpoint, readiness_url=readiness)
    with pytest.raises(GatewayError) as error:
        asyncio.run(ExternalClient(settings, provider).request("test", png))
    return error.value.code


def test_default_still_blocks_the_internal_endpoint(settings, network):
    network["answers"][HOST] = [IP]
    assert call(settings, URL) == "EXTERNAL_UNAVAILABLE"
    assert network["connected"] == []


def test_approved_endpoint_connects_to_the_pinned_ip_with_verified_tls(settings, network):
    settings.external_ocr_trusted_endpoints = APPROVED
    network["answers"][HOST] = [IP]
    assert call(settings, URL) == "EXTERNAL_UNAVAILABLE"  # the fake stream stops after TLS setup
    assert network["connected"] == [IP]
    assert network["seen"] == {"sni": HOST, "verify": ssl.CERT_REQUIRED, "check_hostname": True}


def test_explicit_default_port_and_hostname_case_match(settings, network):
    settings.external_ocr_trusted_endpoints = f"https://WebSolution.CDGS.co.th:443/paddle/api/v1/openthai-text={IP}"
    network["answers"][HOST] = [IP]
    call(settings, URL)
    assert network["connected"] == [IP]


@pytest.mark.parametrize("answers", [["10.254.41.151"], [IP, "10.254.41.151"], [IP, "93.184.216.34"],
                                     [IP, "127.0.0.1"], [IP, "169.254.169.254"], ["::1"], []])
def test_unapproved_or_mixed_dns_answers_are_blocked(settings, network, answers):
    settings.external_ocr_trusted_endpoints = APPROVED
    network["answers"][HOST] = answers
    assert call(settings, URL) == "EXTERNAL_UNAVAILABLE"
    assert network["connected"] == []


@pytest.mark.parametrize("url", ["https://other.cdgs.co.th/paddle/api/v1/openthai-text",
                                 f"https://{HOST}:8443/paddle/api/v1/openthai-text",
                                 f"https://{HOST}/paddle/api/v1/other",
                                 f"https://{HOST}/paddle/api/v1/openthai-text/",
                                 f"https://{HOST}/paddle/api/v1/OPENTHAI-TEXT"])
def test_wrong_hostname_port_or_path_is_not_trusted(settings, network, url):
    settings.external_ocr_trusted_endpoints = APPROVED
    network["answers"]["other.cdgs.co.th"] = [IP]
    network["answers"][HOST] = [IP]
    assert call(settings, url) == "EXTERNAL_UNAVAILABLE"
    assert network["connected"] == []


def test_readiness_path_is_not_trusted_unless_listed(settings, network):
    settings.external_ocr_trusted_endpoints = APPROVED
    network["answers"][HOST] = [IP]
    assert call(settings, URL, readiness=f"https://{HOST}/paddle/api/v1/readiness", png=None) == "EXTERNAL_UNAVAILABLE"
    assert network["connected"] == []


def test_public_endpoints_are_unchanged(settings, network):
    settings.external_ocr_trusted_endpoints = APPROVED
    network["answers"]["ocr.example"] = ["93.184.216.34"]
    call(settings, "https://ocr.example/api/v1/ocr-text")
    assert network["connected"] == ["93.184.216.34"]
    network["connected"].clear()
    network["answers"]["ocr.example"] = [IP]  # the approved IP is not approved for another hostname
    call(settings, "https://ocr.example/api/v1/ocr-text")
    assert network["connected"] == []


def test_dns_rebinding_after_an_approved_answer_is_blocked(monkeypatch):
    async def scenario():
        backend = PinnedBackend(False, (HOST, 443, frozenset({ipaddress.ip_address(IP)})))
        loop = asyncio.get_running_loop()
        answers, connected = [IP], []

        async def resolve(*args, **kwargs):
            return [(None, None, None, None, (address, 443)) for address in answers]

        async def connect(host, *args):
            connected.append(host)
            return "stream"

        monkeypatch.setattr(loop, "getaddrinfo", resolve)
        monkeypatch.setattr(backend.backend, "connect_tcp", connect)
        assert await backend.connect_tcp(HOST, 443) == "stream"
        for rebound in (["127.0.0.1"], ["169.254.169.254"], ["10.254.41.151"], [IP, "127.0.0.1"]):
            answers[:] = rebound
            with pytest.raises(httpcore.ConnectError):
                await backend.connect_tcp(HOST, 443)
        assert connected == [IP]
    asyncio.run(scenario())


def test_parser_accepts_only_exact_single_private_addresses():
    parsed = trusted_internal_endpoints(f" {APPROVED} , https://other.example:8443/x=fd00::5 ")
    assert parsed == {(HOST, 443, "/paddle/api/v1/openthai-text"): frozenset({ipaddress.ip_address(IP)}),
                      ("other.example", 8443, "/x"): frozenset({ipaddress.ip_address("fd00::5")})}
    assert trusted_internal_endpoints("") == {}


@pytest.mark.parametrize("value", [
    f"{URL}=127.0.0.1", f"{URL}=169.254.169.254", f"{URL}=::1", f"{URL}=fe80::1", f"{URL}=0.0.0.0",
    f"{URL}=8.8.8.8", f"{URL}=100.64.0.1", f"{URL}=10.0.0.0/8", f"{URL}=10.254.41.0/24", f"{URL}=::ffff:10.254.41.150",
    f"http://{HOST}/paddle/api/v1/openthai-text={IP}", f"https://{IP}/paddle/api/v1/openthai-text={IP}",
    f"{URL}?a=1={IP}", f"https://user:pw@{HOST}/x={IP}", f"https://{HOST}/a/../b={IP}", URL, f"={IP}",
])
def test_parser_rejects_unsafe_entries(value):
    with pytest.raises(ValueError):
        trusted_internal_endpoints(value)


def test_invalid_setting_stops_startup_and_providers_cannot_carry_it(tmp_path):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, external_ocr_trusted_endpoints=f"{URL}=10.0.0.0/8")
    with pytest.raises(ValidationError):  # database/UI provider configs cannot add the allowlist
        Provider(name="OpenThai", endpoint=URL, external_ocr_trusted_endpoints=APPROVED)


class WireStream(Stream):
    """Completes TLS and records the HTTP/1.1 bytes httpx writes, then fails the read."""

    async def start_tls(self, ssl_context, server_hostname=None, timeout=None):
        self.seen.update(sni=server_hostname, verify=ssl_context.verify_mode, wire=b"")
        return self

    def get_extra_info(self, info):
        return None

    async def write(self, buffer, timeout=None):
        self.seen["wire"] += buffer

    async def read(self, max_bytes, timeout=None):
        raise httpcore.ReadError("test stops after the request was written")


@pytest.mark.parametrize("endpoint", [URL, "https://WEBSOLUTION.cdgs.co.th:443/paddle/api/v1/openthai-text",
                                      f"https://{HOST}/paddle/api/v1/./openthai-text",
                                      f"https://{HOST}/paddle/api/v1/x/../openthai-text"])
def test_match_uses_the_request_line_httpx_actually_sends(settings, network, monkeypatch, endpoint):
    async def connect_tcp(self, host, port, *args, **kwargs):
        network["connected"].append(host)
        return WireStream(network["seen"])
    monkeypatch.setattr(AutoBackend, "connect_tcp", connect_tcp)
    settings.external_ocr_trusted_endpoints = APPROVED
    network["answers"][HOST] = [IP]
    assert call(settings, endpoint) == "EXTERNAL_UNAVAILABLE"
    head = network["seen"]["wire"].split(b"\r\n\r\n")[0].split(b"\r\n")
    assert network["connected"] == [IP] and network["seen"]["sni"] == HOST
    assert head[0] == b"POST /paddle/api/v1/openthai-text HTTP/1.1"
    assert b"Host: " + HOST.encode() in head


@pytest.mark.parametrize("endpoint", [f"https://{HOST}/paddle//api/v1/openthai-text",
                                      f"https://{HOST}/paddle/api/v1/openthai%2Dtext",
                                      f"https://{HOST}./paddle/api/v1/openthai-text"])
def test_other_encodings_of_the_path_or_host_are_not_trusted(settings, network, endpoint):
    settings.external_ocr_trusted_endpoints = APPROVED
    network["answers"][HOST] = [IP]
    network["answers"][HOST + "."] = [IP]
    assert call(settings, endpoint) == "EXTERNAL_UNAVAILABLE"
    assert network["connected"] == []


def managed(**changes):
    return {"name": "OpenThai internal", "endpoint": URL, "auth_mode": "none", **changes}


def test_public_api_and_database_cannot_set_or_widen_the_allowlist(client, network):
    from app.db.models import ExternalProvider
    from app.integrations.external_ocr import get_provider
    settings = client.app.state.settings
    for extra in ({"external_ocr_trusted_endpoints": APPROVED}, {"trusted_ips": [IP]}, {"allow_private": True}):
        assert client.post("/api/external-providers", json=managed(**extra)).status_code == 422
        assert client.post("/api/external-providers/validate", json=managed(**extra)).status_code == 422
    created = client.post("/api/external-providers", json=managed())
    assert created.status_code == 201, created.text  # a hostname endpoint may be saved ...
    provider_id = created.json()["id"]
    assert client.put("/api/external-providers/" + provider_id,
                      json=managed(external_ocr_trusted_endpoints=APPROVED)).status_code == 422
    assert settings.external_ocr_trusted_endpoints == ""
    network["answers"][HOST] = [IP]
    with pytest.raises(GatewayError) as error:  # ... but without the server setting it cannot connect
        asyncio.run(ExternalClient(settings, get_provider(settings, provider_id)).request("test", b"png"))
    assert error.value.code == "EXTERNAL_UNAVAILABLE" and network["connected"] == []
    with client.app.state.database.session_factory() as session:  # a tampered stored config is rejected
        record = session.get(ExternalProvider, provider_id)
        record.config = {**record.config, "external_ocr_trusted_endpoints": APPROVED}
        session.commit()
    with pytest.raises(ValidationError):
        get_provider(settings, provider_id)
    assert settings.external_ocr_trusted_endpoints == "" and network["connected"] == []
