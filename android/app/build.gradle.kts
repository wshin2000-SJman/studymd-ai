plugins {
    id("com.android.application")
}

// The APK carries the desktop version number: read it from rust-server/Cargo.toml ([package]).
val cargoVersion: Triple<Int, Int, Int> = run {
    val toml = rootProject.file("../rust-server/Cargo.toml").readText()
    val pkg = toml.substringAfter("[package]").substringBefore("\n[")
    val m = Regex("""(?m)^version\s*=\s*"(\d+)\.(\d+)\.(\d+)"""").find(pkg)
        ?: error("no version = \"x.y.z\" in the [package] section of rust-server/Cargo.toml")
    val (major, minor, patch) = m.destructured
    Triple(major.toInt(), minor.toInt(), patch.toInt())
}

val packedAbis: List<String> = providers.gradleProperty("mtl.abis").orNull
    ?.split(',')?.map { it.trim() }?.filter { it.isNotEmpty() }
    ?: listOf("arm64-v8a")

android {
    namespace = "com.mytinylibrary.app"
    compileSdk = 36
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "com.mytinylibrary.app"
        minSdk = 29
        targetSdk = 36
        val (major, minor, patch) = cargoVersion
        versionCode = major * 10000 + minor * 100 + patch
        versionName = "$major.$minor.$patch"
        ndk {
            abiFilters += packedAbis
        }
        // No AndroidX: the platform's own (JUnit 3) instrumentation runner.
        testInstrumentationRunner = "android.test.InstrumentationTestRunner"
    }

    // SDK optional libraries (shipped with the SDK and the device, not downloaded).
    useLibrary("android.test.runner")
    useLibrary("android.test.base")

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    // Nothing beyond the Kotlin stdlib that AGP's built-in Kotlin adds by itself.
    // JVM unit tests (src/test) need JUnit 4, which is NOT on the approved list yet
    // (docs/security/2026-12-24-android-reader-deps.md). Waiting for approval:
    // testImplementation("junit:junit:4.13.2")
}
