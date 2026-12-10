[CmdletBinding()]
param(
    [string]$Sdk = "$env:LOCALAPPDATA\Android\Sdk",
    [string]$Jdk = "$env:ProgramFiles\Android\Android Studio\jbr",
    [string]$BuildTools = '36.0.0',
    [string]$WebDist,
    [string]$SigningKey,
    [string]$KeyAlias = 'desklink',
    [ValidateRange(1, 2100000000)][int]$VersionCode,
    [string]$VersionName
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if (!$VersionName) { $VersionName = (Get-Content (Join-Path $root 'server/VERSION') -Raw).Trim() }
if (!$PSBoundParameters.ContainsKey('VersionCode')) {
    $version = [version]$VersionName
    $VersionCode = 1L + (($version.Major * 256L + $version.Minor) * 65536L) + $version.Build
    if ($version.Major -gt 255 -or $version.Minor -gt 255 -or $version.Build -lt 0 -or
        $version.Build -gt 65535 -or $VersionCode -gt 2100000000) {
        throw 'Release version is outside APK version-code limits.'
    }
}
$out = Join-Path $root 'build/android'
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')
$work = Join-Path $tempRoot ('desklink-android-' + [guid]::NewGuid().ToString('N'))
$toolsDir = Join-Path $Sdk "build-tools/$BuildTools"
$androidJar = Join-Path $Sdk 'platforms/android-34/android.jar'
$aapt = Join-Path $toolsDir 'aapt2.exe'
$jar = Join-Path $Jdk 'bin/jar.exe'
$debugKey = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.android/debug.keystore'
function Run-Tool([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with $LASTEXITCODE" }
}
$previousJava = $env:JAVA_HOME
try {
    $env:JAVA_HOME = $Jdk
    if (!$WebDist) {
        Push-Location (Join-Path $root 'clients/web')
        try {
            if (!(Test-Path -LiteralPath 'node_modules/vite/package.json')) { Run-Tool 'npm.cmd' @('ci') }
            Run-Tool 'npm.cmd' @('run','build')
            $WebDist = (Resolve-Path -LiteralPath 'dist').Path
        } finally { Pop-Location }
    }
    $null = New-Item -ItemType Directory -Path $out,"$work/classes","$work/dex" -Force
    Copy-Item -LiteralPath "$PSScriptRoot/res","$PSScriptRoot/src" -Destination $work -Recurse
    Copy-Item -LiteralPath "$PSScriptRoot/AndroidManifest.xml" -Destination $work
    if ($SigningKey) {
        if (!(Test-Path -LiteralPath $SigningKey -PathType Leaf) -or !$env:DESKLINK_ANDROID_STORE_PASSWORD -or !$env:DESKLINK_ANDROID_KEY_PASSWORD) {
            throw 'The Android release keystore and both signing passwords are required.'
        }
        $signing = @('--ks',$SigningKey,'--ks-key-alias',$KeyAlias,'--ks-pass','env:DESKLINK_ANDROID_STORE_PASSWORD','--key-pass','env:DESKLINK_ANDROID_KEY_PASSWORD')
    } else {
        if (!(Test-Path -LiteralPath $debugKey)) {
            $debugKey = Join-Path $out 'local-debug.keystore'
            if (!(Test-Path -LiteralPath $debugKey)) {
                Run-Tool "$Jdk/bin/keytool.exe" @('-genkeypair','-keystore',$debugKey,'-storepass','android','-keypass','android','-alias','androiddebugkey','-keyalg','RSA','-keysize','2048','-validity','3650','-dname','CN=Desklink local development')
            }
        }
        $signing = @('--ks',$debugKey,'--ks-key-alias','androiddebugkey','--ks-pass','pass:android','--key-pass','pass:android')
    }
    Run-Tool $aapt @('compile','--dir',"$work/res",'-o',"$work/resources.zip")
    $null = New-Item -ItemType Directory -Path "$work/assets/web"
    Copy-Item -LiteralPath "$WebDist/index.html","$WebDist/assets" -Destination "$work/assets/web" -Recurse
    Run-Tool $aapt @('link','-o',"$work/app.apk",'-I',$androidJar,'--manifest',"$work/AndroidManifest.xml",
        '--version-code',"$VersionCode",'--version-name',$VersionName,'--replace-version',"$work/resources.zip")
    Run-Tool "$Jdk/bin/javac.exe" @('--release','8','-encoding','UTF-8','-classpath',$androidJar,'-d',"$work/classes","$work/src/site/junhyuk/desklink/ViewerActivity.java")
    Run-Tool $jar @('cf',"$work/classes.jar",'-C',"$work/classes",'.')
    Run-Tool "$toolsDir/d8.bat" @('--min-api','26','--lib',$androidJar,'--output',"$work/dex","$work/classes.jar")
    Run-Tool $jar @('uf',"$work/app.apk",'-C',"$work/dex",'classes.dex','-C',$work,'assets')
    Run-Tool "$toolsDir/zipalign.exe" @('-f','4',"$work/app.apk","$work/aligned.apk")
    Run-Tool "$toolsDir/apksigner.bat" (@('sign') + $signing + @('--out',"$work/Desklink.apk","$work/aligned.apk"))
    Run-Tool "$toolsDir/apksigner.bat" @('verify','--verbose',"$work/Desklink.apk")
    Copy-Item -LiteralPath "$work/Desklink.apk" -Destination "$out/Desklink.apk" -Force
    Write-Output "$out/Desklink.apk"
} finally {
    $env:JAVA_HOME = $previousJava
    if ((Split-Path $work -Parent) -eq $tempRoot -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
