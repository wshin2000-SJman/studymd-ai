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

// Release signing comes from the environment, and only when it is there (CI's tag/dispatch job sets
// it from the repository secrets, docs/android-signing.md). Debug and PR builds need none of it;
// without it assembleRelease makes an unsigned APK (app-release-unsigned.apk).
val releaseKeystore: String? = providers.environmentVariable("MTL_KEYSTORE_FILE").orNull?.takeIf { it.isNotBlank() }
fun signingEnv(name: String): String =
    providers.environmentVariable(name).orNull?.takeIf { it.isNotEmpty() }
        ?: error("MTL_KEYSTORE_FILE is set but $name is missing")

android {
    namespace = "com.mytinylibrary.app"
    compileSdk = 36
    buildToolsVersion = "36.0.0"
    // Keep in step with NDK_VERSION in .github/workflows/android.yml (preinstalled on the runner),
    // so AGP never downloads another NDK.
    ndkVersion = "27.3.13750724"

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

    releaseKeystore?.let { keystore ->
        signingConfigs {
            create("release") {
                storeFile = file(keystore)
                storePassword = signingEnv("MTL_KEYSTORE_PASSWORD")
                keyAlias = signingEnv("MTL_KEY_ALIAS")
                keyPassword = signingEnv("MTL_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            if (releaseKeystore != null) signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    // libmtl.so is built and stripped by cargo already: keep it as it is, so AGP does not need
    // an NDK of its own to strip it again.
    packaging {
        jniLibs {
            keepDebugSymbols += "**/libmtl.so"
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

// No dependencies: only the Kotlin stdlib that AGP's built-in Kotlin adds by itself. All tests
// (pure-logic and smoke) are in src/androidTest on the platform JUnit 3 runner, so no JUnit jar.
