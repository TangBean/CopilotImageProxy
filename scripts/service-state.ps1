# The manager can replace or delete the state while either script is polling it.
function Read-ServiceState([string]$Path) {
    try {
        $file = [IO.File]::Open($Path, 'Open', 'Read', 'Read, Delete')
    } catch [IO.FileNotFoundException] {
        return $null
    }
    $reader = [IO.StreamReader]::new($file)
    try { $json = $reader.ReadToEnd() }
    finally { $reader.Dispose() }
    if ([string]::IsNullOrWhiteSpace($json)) { throw 'The managed service state is empty.' }
    $state = $json | ConvertFrom-Json -ErrorAction Stop
    if ($null -eq $state) { throw 'The managed service state is invalid.' }
    return $state
}
