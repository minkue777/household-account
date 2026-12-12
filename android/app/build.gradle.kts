import java.io.FileInputStream
import java.util.Properties
import java.net.URI
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("com.google.gms.google-services")
}

val keystorePropertiesFile = rootProject.file("keystore.properties")
val keystoreProperties = Properties().apply {
    if (keystorePropertiesFile.exists()) {
        FileInputStream(keystorePropertiesFile).use(::load)
    }
}
val googleWebClientId = providers.gradleProperty("GOOGLE_WEB_CLIENT_ID")
    .orElse(providers.environmentVariable("GOOGLE_WEB_CLIENT_ID"))
    .getOrElse("")
val webEnvironmentVersion = providers.gradleProperty("WEB_ENVIRONMENT_VERSION")
    .orElse(providers.environmentVariable("WEB_ENVIRONMENT_VERSION")).getOrElse("production-v1")
val webAppUrl = providers.gradleProperty("WEB_APP_URL")
    .orElse(providers.environmentVariable("WEB_APP_URL"))
    .getOrElse("https://household-account-app-demo-v1.vercel.app/")
require(webEnvironmentVersion.matches(Regex("[A-Za-z0-9._-]{1,64}")))
val webAppUri = URI(webAppUrl)
val notificationDiagnostics = providers.gradleProperty("notificationDiagnostics")
    .map(String::toBooleanStrict).getOrElse(false)
val firebaseEmulatorE2e = providers.gradleProperty("firebaseE2e")
    .map(String::toBoolean).getOrElse(false)
val firebaseWebEmulatorE2e = providers.gradleProperty("firebaseWebE2e")
    .map(String::toBoolean).getOrElse(false)
require(!firebaseWebEmulatorE2e || firebaseEmulatorE2e) { "Firebase Web E2E requires the isolated Firebase E2E runner" }
require(webAppUri.scheme == "https" && !webAppUri.host.isNullOrBlank() &&
    webAppUri.userInfo == null && webAppUri.fragment == null && webAppUri.query == null) {
    "WEB_APP_URL must be an HTTPS deployment URL without credentials, query or fragment"
}

android {
    namespace = "com.household.account"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.household.account"
        minSdk = 26
        targetSdk = 34
        versionCode = 54
        versionName = "2.0.16"

        buildConfigField("String", "GOOGLE_WEB_CLIENT_ID", "\"$googleWebClientId\"")
        buildConfigField("String", "WEB_ENVIRONMENT_VERSION", "\"$webEnvironmentVersion\"")
        buildConfigField("String", "WEB_APP_URL", "\"$webAppUrl\"")

        testInstrumentationRunner = if (firebaseEmulatorE2e) {
            "com.household.account.e2e.FirebaseEmulatorTestRunner"
        } else {
            "androidx.test.runner.AndroidJUnitRunner"
        }
        // 기본 기기 검증과 서버까지 연결하는 E2E를 서로 독립적인 실행 대상으로 둡니다.
        testInstrumentationRunnerArguments[
            if (firebaseEmulatorE2e) "annotation" else "notAnnotation"
        ] = "com.household.account.e2e.FirebaseEmulatorE2E"
    }
    if (firebaseEmulatorE2e) {
        sourceSets.getByName("debug") {
            manifest.srcFile("src/firebaseE2e/AndroidManifest.xml")
            if (firebaseWebEmulatorE2e) {
                res.srcDir("src/firebaseWebE2e/res")
                res.srcDir(layout.buildDirectory.dir("generated/e2eTrust/res"))
            } else {
                res.srcDir("src/firebaseE2e/res")
            }
        }
    }
    buildFeatures {
        buildConfig = true
    }
    signingConfigs {
        if (keystorePropertiesFile.exists()) {
            create("release") {
                keyAlias = keystoreProperties["keyAlias"] as String
                keyPassword = keystoreProperties["keyPassword"] as String
                storeFile = rootProject.file(keystoreProperties["storeFile"] as String)
                storePassword = keystoreProperties["storePassword"] as String
            }
        }
    }

    buildTypes {
        debug {
            buildConfigField("boolean", "NOTIFICATION_DIAGNOSTICS", notificationDiagnostics.toString())
        }
        release {
            buildConfigField("boolean", "NOTIFICATION_DIAGNOSTICS", "false")
            isMinifyEnabled = false
            if (keystorePropertiesFile.exists()) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    // Core Android
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.7.0")
    implementation("androidx.webkit:webkit:1.10.0")
    implementation("androidx.credentials:credentials:1.3.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.3.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    implementation("androidx.cardview:cardview:1.0.0")
    implementation("com.google.android.material:material:1.11.0")
    implementation("com.google.android.flexbox:flexbox:3.0.0")

    // Firebase (알림 서비스용)
    implementation(platform("com.google.firebase:firebase-bom:34.16.0"))
    implementation("com.google.firebase:firebase-firestore")
    implementation("com.google.firebase:firebase-messaging")
    implementation("com.google.firebase:firebase-auth")
    implementation("com.google.firebase:firebase-functions")
    implementation("com.google.firebase:firebase-installations")
    implementation("com.google.firebase:firebase-appcheck-playintegrity")

    // Android 결제 수집 Queue의 process 복구·지수 backoff 전송
    implementation("androidx.work:work-runtime-ktx:2.9.0")

    // Coroutines (알림 서비스용)
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.7.3")

    // Testing
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.7.3")
    androidTestImplementation("androidx.test:core-ktx:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.7.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
}
