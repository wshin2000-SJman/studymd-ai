package com.mytinylibrary.app

/**
 * The little JSON the shell needs: quoting a string for `evaluateJavascript`, and reading the flat
 * objects `NativeServer` answers (`{"port":…,"code":"…"}`, `{"path":"…"}`, `{"error":"…"}`).
 * Pure Kotlin (no org.json: that is an Android class and only a stub in JVM tests).
 */
object Json {
    /** A JSON string literal, also safe as a JavaScript string literal. */
    fun quote(s: String): String {
        val b = StringBuilder(s.length + 2)
        b.append('"')
        for (c in s) {
            when (c) {
                '"' -> b.append("\\\"")
                '\\' -> b.append("\\\\")
                '\n' -> b.append("\\n")
                '\r' -> b.append("\\r")
                '\t' -> b.append("\\t")
                '\u2028', '\u2029' -> b.append(String.format("\\u%04x", c.code))
                else -> if (c < ' ') b.append(String.format("\\u%04x", c.code)) else b.append(c)
            }
        }
        b.append('"')
        return b.toString()
    }

    /**
     * Reads one flat object whose values are strings, numbers (as [Long] or [Double]), booleans or
     * null. Anything else (nested values, trailing text, bad syntax) gives null.
     */
    fun parseFlat(text: String): Map<String, Any?>? = try {
        Reader(text).readObject()
    } catch (ignored: IllegalArgumentException) {
        null
    }

    private class Reader(private val s: String) {
        private var i = 0

        fun readObject(): Map<String, Any?> {
            val out = LinkedHashMap<String, Any?>()
            skipSpace()
            expect('{')
            skipSpace()
            if (peek() == '}') {
                i++
            } else {
                while (true) {
                    skipSpace()
                    val key = readString()
                    skipSpace()
                    expect(':')
                    skipSpace()
                    out[key] = readValue()
                    skipSpace()
                    when (next()) {
                        ',' -> continue
                        '}' -> break
                        else -> fail()
                    }
                }
            }
            skipSpace()
            if (i != s.length) fail()
            return out
        }

        private fun readValue(): Any? = when (val c = peek()) {
            '"' -> readString()
            't' -> word("true", true)
            'f' -> word("false", false)
            'n' -> word("null", null)
            else -> if (c == '-' || c in '0'..'9') readNumber() else fail()
        }

        private fun word(w: String, value: Any?): Any? {
            if (!s.startsWith(w, i)) fail()
            i += w.length
            return value
        }

        private fun readNumber(): Any {
            val start = i
            while (i < s.length && (s[i] in '0'..'9' || s[i] in "+-.eE")) i++
            val t = s.substring(start, i)
            return t.toLongOrNull() ?: t.toDoubleOrNull() ?: fail()
        }

        private fun readString(): String {
            expect('"')
            val b = StringBuilder()
            while (true) {
                val c = next()
                when {
                    c == '"' -> return b.toString()
                    c == '\\' -> when (val e = next()) {
                        '"', '\\', '/' -> b.append(e)
                        'b' -> b.append('\b')
                        'f' -> b.append('\u000c')
                        'n' -> b.append('\n')
                        'r' -> b.append('\r')
                        't' -> b.append('\t')
                        'u' -> {
                            if (i + 4 > s.length) fail()
                            val code = s.substring(i, i + 4).toIntOrNull(16) ?: fail()
                            b.append(code.toChar())
                            i += 4
                        }
                        else -> fail()
                    }
                    c < ' ' -> fail()
                    else -> b.append(c)
                }
            }
        }

        private fun skipSpace() {
            while (i < s.length && s[i].isWhitespace()) i++
        }

        private fun peek(): Char = if (i < s.length) s[i] else fail()

        private fun next(): Char = if (i < s.length) s[i++] else fail()

        private fun expect(c: Char) {
            if (next() != c) fail()
        }

        private fun fail(): Nothing = throw IllegalArgumentException("bad JSON")
    }
}
