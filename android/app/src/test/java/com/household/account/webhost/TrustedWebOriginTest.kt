package com.household.account.webhost

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TrustedWebOriginTest {
    @Test fun `같은 호스트라도 다른 포트나 사용자 정보가 붙은 주소에는 네이티브 기능을 허용하지 않는다`() {
        val configured = java.net.URI(TrustedWebOrigin.APP_URL)
        val port = if (configured.port == -1) 443 else configured.port
        val otherPort = if (port == 444) 445 else 444
        val host = configured.host
        assertTrue(TrustedWebOrigin.contains("HTTPS://${host.uppercase()}:$port/settings#app"))
        for (invalid in listOf(
            null, "", "//$host:$port/", "https://$host:$otherPort/", "https://member@$host:$port/",
            "https://$host@outside.test/", "https://$host:$port/%zz"
        )) {
            assertFalse(invalid, TrustedWebOrigin.contains(invalid))
        }
    }

    @Test
    fun `배포 origin의 https 문서만 native host 범위에 포함한다`() {
        assertTrue(TrustedWebOrigin.contains(TrustedWebOrigin.APP_URL))
        assertTrue(TrustedWebOrigin.contains("${TrustedWebOrigin.APP_ORIGIN}/settings?tab=app"))
        assertFalse(TrustedWebOrigin.contains("http://household-account-app-demo-v1.vercel.app/"))
        assertFalse(TrustedWebOrigin.contains("https://household-account-app-demo-v1.vercel.app.evil.test/"))
        assertFalse(TrustedWebOrigin.contains("https://evil.test/?next=${TrustedWebOrigin.APP_ORIGIN}"))
    }
}
