# Zaragoza ApParca 1.6.1 — endpoints del cliente Android

El APK analizado (copia local fuera de Git en `zaragoza_doc/Zaragoza+ApParca_1.6.1_APKPure.apk`, SHA-256 `6b91a14bb2cf9cd34da8eec98aca4332ef5507d2880122a4a334afb2a8cd0ca8`) implementa 22 operaciones de la API OPS. Todas usan `POST`. Para construir una URL, concatena la base de su tabla con la ruta, respetando las mayúsculas. Por ejemplo, la consulta de plazas libres usa `POST http://81.47.179.119:5499/OPSUserWebServicesGeosLab/WSUserManagement.asmx/QueryFreeSpacesJSON`.

El inventario procede del análisis estático del APK. Los cuerpos documentados se han reconstruido a partir del código y las anotaciones Jackson. La disponibilidad del servicio y el tráfico real quedan sin verificar.

## Gestión de usuarios, saldo, servicios y plazas libres

Base `http://81.47.179.119:5499/OPSUserWebServicesGeosLab/WSUserManagement.asmx`

| Ruta | Función |
|---|---|
| [`/LoginUserJSON`](#loginuserjson) | Iniciar sesión |
| [`/RecoverPasswordJSON`](#recoverpasswordjson) | Recuperar la contraseña |
| [`/RegisterUserJSON`](#registeruserjson) | Registrar un usuario |
| [`/QueryUserJSON`](#queryuserjson) | Consultar el usuario |
| [`/UpdateUserJSON`](#updateuserjson) | Actualizar el usuario |
| [`/QueryUserCreditJSON`](#queryusercreditjson) | Consultar el saldo |
| [`/RechargeUserCreditJSON`](#rechargeusercreditjson) | Recargar el saldo |
| [`/QueryUserOperationsJSON`](#queryuseroperationsjson) | Consultar las operaciones del usuario |
| [`/QueryUserReportJSON`](#queryuserreportjson) | Consultar el informe del usuario |
| [`/QueryBonusServicesJSON`](#querybonusservicesjson) | Consultar los servicios de bonos |
| [`/QueryUserBonusJSON`](#queryuserbonusjson) | Consultar los bonos del usuario |
| [`/BuyServiceJSON`](#buyservicejson) | Comprar un servicio |
| [`/QueryFreeSpacesJSON`](#queryfreespacesjson) | Consultar las plazas libres |

## Estacionamiento y multas

Base `http://81.47.179.119:5499/OPSWebServicesGeosLab/WSMobilePayment.asmx`

| Ruta | Función |
|---|---|
| [`/QueryParkingStatusJSON`](#queryparkingstatusjson) | Consultar el estado del estacionamiento |
| [`/QueryParkingOperationJSON`](#queryparkingoperationjson) | Consultar una operación de estacionamiento |
| [`/QueryParkingOperationWithTimeStepsJSON`](#queryparkingoperationwithtimestepsjson) | Consultar las opciones de estacionamiento por tramos de tiempo |
| [`/ConfirmParkingOperationJSON`](#confirmparkingoperationjson) | Confirmar el estacionamiento |
| [`/QueryUnParkingOperationJSON`](#queryunparkingoperationjson) | Consultar la operación de fin de estacionamiento |
| [`/ConfirmUnParkingOperationJSON`](#confirmunparkingoperationjson) | Confirmar el fin de estacionamiento |
| [`/QueryFinePaymentQuantityJSON`](#queryfinepaymentquantityjson) | Consultar el importe de una multa |
| [`/ConfirmFinePaymentJSON`](#confirmfinepaymentjson) | Confirmar el pago de una multa |
| [`/QueryFileJSON`](#queryfilejson) | Consultar un fichero |

## Formato HTTP y lectura de los ejemplos

El cliente configura `Authorization: Basic …`, `Accept: application/json` y `Accept-Encoding: gzip`. Para el POST usa `Content-Type: application/x-www-form-urlencoded`. El formulario tiene un campo llamado `jsonIn`. Su valor es un texto JSON con un objeto raíz `geoslab_in`. El cliente calcula el campo de autenticación `ah` antes de serializar ese objeto.

Los ejemplos de cada ruta muestran el valor **ya decodificado** de `jsonIn`. Los textos entre ángulos identifican el campo Java del que procede el valor. Los números ilustran el tipo JSON. Los identificadores y valores de autenticación son ficticios. El modelo del cliente permite identificar nombres y tipos, pero la obligatoriedad, las unidades de los importes, el tratamiento de los valores ausentes y las reglas de validación del servidor quedan sin confirmar.

Por ejemplo, este sería el cuerpo HTTP de una consulta ficticia de plazas libres, después de codificar el formulario:

```text
jsonIn=%7B%22geoslab_in%22%3A%7B%22mui%22%3A%22demo%22%2C%22lt%22%3A%2241.65%22%2C%22ln%22%3A%22-0.88%22%2C%22min%22%3A15%2C%22ah%22%3A%22DEMO%22%7D%7D
```

El modelo de respuesta de esa consulta contiene el objeto `geoslab_out`. Dentro, `spaces.spc` es un array. Este ejemplo ilustra el anidamiento con valores ficticios:

```json
{
  "geoslab_out": {
    "r": 1,
    "t": "<time>",
    "spaces": {
      "spc": [
        {
          "spcid": "<spaceId>",
          "lt": "41.65",
          "ln": "-0.88",
          "zo": "<zone>",
          "spc_t": "<spaceTime>"
        }
      ]
    }
  }
}
```


## Cuerpos y respuestas por operación

### LoginUserJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "cid": "<gcmId>",
    "os": 1,
    "pw": "<password>",
    "un": "<userName>",
    "v": "<version>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta. Si es positivo, el flujo de login lo guarda como identificador de usuario móvil.

### RecoverPasswordJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "p": "<plate>",
    "em": "<userId>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta.

### RegisterUserJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "abn": "<addressBuildingNumber>",
    "aci": "<addressCity>",
    "add": "<addressDepartmentDoor>",
    "adf": "<addressDepartmentFloor>",
    "adl": "<addressDepartmentLetterNumber>",
    "ads": "<addressDepartmentStair>",
    "apc": "<addressPostalCode>",
    "apr": "<addressProvince>",
    "asn": "<addressStreetName>",
    "amp": "<alternativeMobilePhone>",
    "ah": "<authHash>",
    "em": "<email>",
    "fs": "<firstSurname>",
    "mmp": "<mainMobilePhone>",
    "mui": "<mobileUserId>",
    "na": "<names>",
    "nif": "<nif>",
    "notifications": {
      "fn": "<fineNotifications>",
      "ba": "<minimumBalanceNotifications>",
      "q_ba": "<quantityMinimumBalanceNotifications>",
      "re": "<rechargeNotifications>",
      "t_unp": "<timeUnparkingNotifications>",
      "unp": "<unparkingNotifications>"
    },
    "pw": "<password>",
    "plates": [
      "<plates>"
    ],
    "ss": "<secondSurname>",
    "un": "<userName>",
    "val": 1
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta.

La pantalla de alta pasa un `OPSUser` al constructor de la petición. El modelo también hereda `r` del tipo de respuesta. Su presencia en una petición real de alta queda sin verificar.

### QueryUserJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "mui": "<mobileUserId>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Modelo de perfil `OPSUser`. El lector acepta las matrículas en `plates.plate[]`. Campos del modelo: `abn` (addressBuildingNumber, texto), `aci` (addressCity, texto), `add` (addressDepartmentDoor, texto), `adf` (addressDepartmentFloor, texto), `adl` (addressDepartmentLetterNumber, texto), `ads` (addressDepartmentStair, texto), `apc` (addressPostalCode, texto), `apr` (addressProvince, texto), `asn` (addressStreetName, texto), `amp` (alternativeMobilePhone, texto), `ah` (authHash, texto), `em` (email, texto), `fs` (firstSurname, texto), `mmp` (mainMobilePhone, texto), `mui` (mobileUserId, texto), `na` (names, texto), `nif` (nif, texto), `notifications` (notifications, objeto), `pw` (password, texto), `plates` (plates, array), `ss` (secondSurname, texto), `un` (userName, texto), `val` (validateNewConditionsIsNecessary, entero).

Hereda `r` (resultado entero).

### UpdateUserJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "abn": "<addressBuildingNumber>",
    "aci": "<addressCity>",
    "add": "<addressDepartmentDoor>",
    "adf": "<addressDepartmentFloor>",
    "adl": "<addressDepartmentLetterNumber>",
    "ads": "<addressDepartmentStair>",
    "apc": "<addressPostalCode>",
    "apr": "<addressProvince>",
    "asn": "<addressStreetName>",
    "amp": "<alternativeMobilePhone>",
    "ah": "<authHash>",
    "em": "<email>",
    "fs": "<firstSurname>",
    "mmp": "<mainMobilePhone>",
    "mui": "<mobileUserId>",
    "na": "<names>",
    "nif": "<nif>",
    "notifications": {
      "fn": "<fineNotifications>",
      "ba": "<minimumBalanceNotifications>",
      "q_ba": "<quantityMinimumBalanceNotifications>",
      "re": "<rechargeNotifications>",
      "t_unp": "<timeUnparkingNotifications>",
      "unp": "<unparkingNotifications>"
    },
    "pw": "<password>",
    "plates": [
      "<plates>"
    ],
    "ss": "<secondSurname>",
    "un": "<userName>",
    "val": 1
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Modelo de perfil `OPSUser`. El lector acepta las matrículas en `plates.plate[]`. Campos del modelo: `abn` (addressBuildingNumber, texto), `aci` (addressCity, texto), `add` (addressDepartmentDoor, texto), `adf` (addressDepartmentFloor, texto), `adl` (addressDepartmentLetterNumber, texto), `ads` (addressDepartmentStair, texto), `apc` (addressPostalCode, texto), `apr` (addressProvince, texto), `asn` (addressStreetName, texto), `amp` (alternativeMobilePhone, texto), `ah` (authHash, texto), `em` (email, texto), `fs` (firstSurname, texto), `mmp` (mainMobilePhone, texto), `mui` (mobileUserId, texto), `na` (names, texto), `nif` (nif, texto), `notifications` (notifications, objeto), `pw` (password, texto), `plates` (plates, array), `ss` (secondSurname, texto), `un` (userName, texto), `val` (validateNewConditionsIsNecessary, entero).

Hereda `r` (resultado entero).

El serializador de actualización excluye la propiedad heredada `r`.

### QueryUserCreditJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "mui": "<mobileUserId>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta.

### RechargeUserCreditJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "am": "<dsAmount>",
    "cid": "<gcmId>",
    "mui": "<mobileUserId>",
    "os": 1,
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `mc` (dsMerchantCode, texto), `mu` (dsMerchantURL, texto), `or` (dsOrder, texto), `pd` (dsProductDescription, texto), `si` (dsSignature, texto), `sv` (dsSignatureVersion, texto), `te` (dsTerminal, texto), `ti` (dsTitular, texto), `tt` (dsTransactionType, texto).

Hereda `r` (resultado entero).


### QueryUserOperationsJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "d": "<days>",
    "ots": {
      "ot": [
        "<filter>"
      ]
    },
    "mui": "<mobileUserId>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `lst` (list, objeto).

Hereda `r` (resultado entero).

- `geoslab_out.lst` contiene `o` (operations, array).
- `geoslab_out.lst.o[]` contiene `bns` (bonus, texto), `fn` (fineNumber, texto), `fd` (finePaymentDate, texto), `fpd` (fineProcessingDate, texto), `fs` (fineStatus, texto), `on` (operationNumber, texto), `ot` (operationType, texto), `ed` (parkingEndDate, texto), `sd` (parkingStartDate, texto), `pa` (paymentAmount, texto), `pm` (paymentMethod, texto), `pl` (plate, texto), `pp` (postPaid, texto), `rd` (rechargeDate, texto), `zo` (zone, texto).

### QueryUserReportJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "ots": {
      "ot": [
        "<filter>"
      ]
    },
    "mail": "<mail>",
    "mui": "<mobileUserId>",
    "d2": "<reportEndDate>",
    "rfmt": "<reportFormat>",
    "d1": "<reportStartDate>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta.

### QueryBonusServicesJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "mui": "<mobileUserId>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `c_bns` (cbns, texto), `servicelist` (serviceList, objeto), `t` (time, texto).

Hereda `r` (resultado entero).

- `geoslab_out.servicelist` contiene `service` (service, array).
- `geoslab_out.servicelist.service[]` contiene `pa` (paymentAmount, texto), `pnr_id` (pnrid, texto), `pnr_lnk` (pnrlnk, texto), `pnr_n` (pnrn, texto), `pnr_tp` (pnrtp, texto), `srv_d` (srvd, texto), `srv_exp` (srvexp, texto), `srv_ico` (srvico, texto), `srv_id` (srvid, texto), `srv_n` (srvn, texto), `srv_type` (srvtype, texto).

### QueryUserBonusJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "mui": "<mobileUserId>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `bonuslist` (bonusList, objeto), `c_bns` (cbns, texto), `t` (time, texto).

Hereda `r` (resultado entero).

- `geoslab_out.bonuslist` contiene `bonus` (bonus, array).
- `geoslab_out.bonuslist.bonus[]` contiene `bns_t` (bnst, texto), `code` (bonusCode, texto), `code_type` (codetype, texto), `csm` (consumed, texto), `csm_t` (csmt, texto), `exp_t` (expt, texto), `on` (operationNumber, texto), `pa` (paymentAmount, texto), `pnr_id` (pnrid, texto), `pnr_lnk` (pnrlnk, texto), `pnr_n` (pnrn, texto), `pnr_tp` (pnrtp, texto), `srv_d` (srvd, texto), `srv_ico` (srvico, texto), `srv_id` (srvid, texto), `srv_n` (srvn, texto), `srv_type` (srvtype, texto).

### BuyServiceJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "mui": "<mobileUserId>",
    "pnr_id": "<pnrid>",
    "srv_id": "<srvid>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `bonuslist` (bonusList, objeto), `c_bns` (cbns, texto), `t` (time, texto).

Hereda `r` (resultado entero).

- `geoslab_out.bonuslist` contiene `bonus` (bonus, array).
- `geoslab_out.bonuslist.bonus[]` contiene `bns_t` (bnst, texto), `code` (bonusCode, texto), `code_type` (codetype, texto), `csm` (consumed, texto), `csm_t` (csmt, texto), `exp_t` (expt, texto), `on` (operationNumber, texto), `pa` (paymentAmount, texto), `pnr_id` (pnrid, texto), `pnr_lnk` (pnrlnk, texto), `pnr_n` (pnrn, texto), `pnr_tp` (pnrtp, texto), `srv_d` (srvd, texto), `srv_ico` (srvico, texto), `srv_id` (srvid, texto), `srv_n` (srvn, texto), `srv_type` (srvtype, texto).

### QueryFreeSpacesJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "lt": "<lat>",
    "ln": "<lon>",
    "min": 15,
    "mui": "<mobileUserId>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `spaces` (spaceList, objeto), `t` (time, texto).

Hereda `r` (resultado entero).

- `geoslab_out.spaces` contiene `spc` (spaces, array).
- `geoslab_out.spaces.spc[]` contiene `lt` (lat, texto), `ln` (lon, texto), `spcid` (spcid, texto), `spc_t` (spct, texto), `zo` (zone, texto).

### QueryParkingStatusJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "d": "<date>",
    "mui": "<mobileUserIdentifier>",
    "p": "<plate>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `res` (residentZone, objeto), `rot` (rotationZone, objeto).

Hereda `r` (resultado entero).

- `geoslab_out.res` contiene `aq` (accumMoney, entero), `at` (accumTime, entero), `df` (endDate, texto), `ex` (extensionPermitted, entero), `o` (operationType, entero), `g` (parkingSector, texto), `re` (reference, texto), `rfd` (refundableTariff, entero), `r` (result, entero), `di` (startDate, texto), `sta` (status, entero), `id` (tariffId, texto), `ad` (tariffType, texto).
- `geoslab_out.rot` contiene `aq` (accumMoney, entero), `at` (accumTime, entero), `df` (endDate, texto), `ex` (extensionPermitted, entero), `o` (operationType, entero), `g` (parkingSector, texto), `re` (reference, texto), `rfd` (refundableTariff, entero), `r` (result, entero), `di` (startDate, texto), `sta` (status, entero), `id` (tariffId, texto), `ad` (tariffType, texto).

La tarea también procesa las tarifas disponibles bajo `avtar` con las claves `tarid`, `tarad`, `tardesc` y `tarrfd`.

### QueryParkingOperationJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "adc": "<articleCode>",
    "d": "<date>",
    "g": "<parkingSector>",
    "p": "<plate>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `aq` (accumMoney, texto), `at` (accumTime, texto), `d2` (maxDate, texto), `q2` (maxMoney, texto), `t2` (maxTime, texto), `d1` (minDate, texto), `q1` (minMoney, texto), `t1` (minTime, texto), `o` (operationType, entero), `di` (startDate, texto), `ad` (tariff, texto).

Hereda `r` (resultado entero).


### QueryParkingOperationWithTimeStepsJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "adc": "<articleCode>",
    "d": "<date>",
    "g": "<parkingSector>",
    "p": "<plate>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `lst` (list, objeto).

También hereda `aq` (accumMoney, texto), `at` (accumTime, texto), `d2` (maxDate, texto), `q2` (maxMoney, texto), `t2` (maxTime, texto), `d1` (minDate, texto), `q1` (minMoney, texto), `t1` (minTime, texto), `o` (operationType, entero), `di` (startDate, texto), `ad` (tariff, texto) y `r` (resultado entero).

- `geoslab_out.lst` contiene `st` (steps, array).
- `geoslab_out.lst.st[]` contiene `q` (cost, entero), `d` (date, texto), `t` (time, entero).

### ConfirmParkingOperationJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "d": "<date>",
    "cid": "<gcmId>",
    "lt": "<lat>",
    "ln": "<lon>",
    "mui": "<mobileUserIdentifier>",
    "q": "<money>",
    "os": "<operatingSystem>",
    "g": "<parkingSector>",
    "p": "<plate>",
    "re": "<reference>",
    "spcid": "<spaceId>",
    "ad": "<tariff>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta.

### QueryUnParkingOperationJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "d": "<date>",
    "p": "<plate>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `d2` (endDate, texto), `q` (refundedMoney, entero), `d1` (startDate, texto), `ad` (tariff, texto), `t` (time, entero).

Hereda `r` (resultado entero).


### ConfirmUnParkingOperationJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "d": "<date>",
    "cid": "<gcmId>",
    "mui": "<mobileUserIdentifier>",
    "os": 1,
    "p": "<plate>",
    "q": "<refundedMoney>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta.

### QueryFinePaymentQuantityJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "d": "<date>",
    "f": "<fineNumber>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta.

### ConfirmFinePaymentJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "d": "<date>",
    "f": "<fineNumber>",
    "cid": "<gcmId>",
    "mui": "<mobileUserIdentifier>",
    "os": 1,
    "q": "<quantity>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** El cliente solicita un entero JSON como cuerpo de respuesta.

### QueryFileJSON

Valor de `jsonIn`:

```json
{
  "geoslab_in": {
    "fid": "<fileId>",
    "ah": "<authHash>"
  }
}
```

**Respuesta.** Objeto `geoslab_out`. Campos del modelo: `fc` (fileContentRaw, texto).

Hereda `r` (resultado entero).


## Otros servicios configurados

| Uso | URL |
|---|---|
| Vías con estacionamiento regulado | `https://www.zaragoza.es/trafico/estacionamiento/vias_estacionamiento_regulado_UTM30N_ETRS89.json` |
| Mapa base de IDEZar (WMS-C) | `https://idezar.zaragoza.es/IDEZar_Base_Tiled/WMSTileCache` |
| Pasarela de pago Redsys | `https://sis.redsys.es/sis/realizarPago` |

## Cómo contrastar el inventario con el APK

1. Identifica la copia por su SHA-256, `6b91a14bb2cf9cd34da8eec98aca4332ef5507d2880122a4a334afb2a8cd0ca8`.
2. En `resources.arsc`, busca `config_ops_url_user_management` y `config_ops_url_mobile_payment` para localizar las dos bases.
3. En `classes.dex`, inspecciona el método `c()` de las clases bajo `com.geoslab.ops.operation` que construyen las URLs. Cada una selecciona una base y añade el nombre de la operación tras decodificarlo de Base64 y descomprimirlo con zlib.
4. En `OPSOperation`, el método `f()` envía la petición mediante `RestTemplate.exchange`. Para contrastar la configuración cartográfica, consulta `assets/wmsclient/wms.properties`.
5. Para verificar un body, sigue el constructor de la petición desde `OPSService` hasta la clase `$Request`. Lee las anotaciones Jackson `JsonProperty` de sus campos y de las superclases. En `OPSOperation.j()` se serializa la petición y en `OPSOperation.f()` se añade al formulario bajo `jsonIn`.
6. Para verificar la respuesta, consulta el tipo que pasa `$RequestAsyncTask.e()` al lector. Comprueba también el procesamiento posterior cuando el tipo solicitado sea `String`, como ocurre con las tarifas de estacionamiento.
