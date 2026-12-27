# R8 rules for the release APK (debug builds are not shrunk, so CI emulator tests cannot catch
# a class R8 removed: the "Check JNI entry points survive R8" step in android.yml does).

# rust-server/src/android.rs looks this class up by name (find_class) and calls
# HttpBridge.send(String, String, String, byte[]) -> String through JNI. Nothing in Kotlin calls
# send(), so without this rule R8 removes it and Google Drive sync fails on every release APK.
-keep class com.mytinylibrary.app.HttpBridge {
    public static java.lang.String send(java.lang.String, java.lang.String, java.lang.String, byte[]);
}
