package com.mytinylibrary.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class JsonTest {
    @Test
    fun readsTheNativeAnswers() {
        assertEquals(mapOf("port" to 4242L, "code" to "abc"), Json.parseFlat("""{"port":4242,"code":"abc"}"""))
        assertEquals(mapOf("path" to "받은 파일/a.md"), Json.parseFlat("""{"path":"받은 파일/a.md"}"""))
        assertEquals(mapOf("error" to "bad \"x\"\né"), Json.parseFlat("""{"error":"bad \"x\"\né"}"""))
        assertEquals(emptyMap<String, Any?>(), Json.parseFlat(" { } "))
        assertEquals(mapOf("a" to true, "b" to null, "c" to -1.5), Json.parseFlat("""{"a":true,"b":null,"c":-1.5}"""))
    }

    @Test
    fun refusesWhatItCannotRead() {
        assertNull(Json.parseFlat(""))
        assertNull(Json.parseFlat("{"))
        assertNull(Json.parseFlat("""{"a":{"b":1}}"""))
        assertNull(Json.parseFlat("""{"a":1} x"""))
        assertNull(Json.parseFlat("""{"a":"\q"}"""))
        assertNull(Json.parseFlat("""["a"]"""))
    }

    @Test
    fun quoteRoundTrips() {
        val s = "a\"b\\c\nd\u0001e f/한"
        val q = Json.quote(s)
        assertEquals("\"a\\\"b\\\\c\\nd\\u0001e\\u2028f/한\"", q)
        assertEquals(mapOf("k" to s), Json.parseFlat("{\"k\":$q}"))
    }
}
