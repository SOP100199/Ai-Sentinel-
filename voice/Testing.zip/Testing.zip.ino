#include <Arduino.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include "driver/i2s.h"

// ============================================================
// AI SENTINEL
// ESP32 DEVKIT V1
// MAX98357
// PIPER TTS
//
// HTTP WAV -> RING BUFFER -> I2S -> MAX98357 -> SPEAKER
//
// WiFi reception and audio playback are separated using a
// FreeRTOS producer/consumer ring buffer.
//
// ============================================================


// ============================================================
// WIFI
// ============================================================

const char* WIFI_SSID     = "Phoenix";
const char* WIFI_PASSWORD = "bpphcumt";


// ============================================================
// LAPTOP SERVER
// ============================================================

const char* SERVER_IP = "192.168.0.8";
const uint16_t SERVER_PORT = 5000;


// ============================================================
// I2S
// ============================================================

#define I2S_PORT I2S_NUM_0

#define I2S_BCLK 32
#define I2S_LRC  33
#define I2S_DOUT 14

#define SAMPLE_RATE 22050


// ============================================================
// RING BUFFER
//
// 64 KB of audio buffering.
//
// 22050 Hz * 2 bytes = 44100 bytes/sec.
//
// 64 KB is approximately 1.48 seconds of mono audio.
//
// ============================================================

#define AUDIO_RING_SIZE 65536

uint8_t* audioRing = nullptr;

volatile size_t ringWritePos = 0;
volatile size_t ringReadPos  = 0;
volatile size_t ringCount    = 0;

portMUX_TYPE ringMux =
    portMUX_INITIALIZER_UNLOCKED;


// ============================================================
// PLAYBACK STATE
// ============================================================

volatile bool producerFinished = false;
volatile bool producerFailed   = false;
volatile bool playbackFinished = false;


// ============================================================
// WAV INFORMATION
// ============================================================

uint32_t wavSampleRate = 0;
uint16_t wavChannels   = 0;
uint16_t wavBits       = 0;

uint32_t dataSize = 0;


// ============================================================
// AUDIO TASK
// ============================================================

TaskHandle_t audioTaskHandle = nullptr;


// ============================================================
// URL ENCODING
// ============================================================

String urlEncode(const String& input)
{
    String encoded;

    const char* hex =
        "0123456789ABCDEF";

    for (size_t i = 0; i < input.length(); i++)
    {
        unsigned char c =
            input[i];

        if (
            (c >= 'a' && c <= 'z') ||
            (c >= 'A' && c <= 'Z') ||
            (c >= '0' && c <= '9') ||
            c == '-' ||
            c == '_' ||
            c == '.' ||
            c == '~'
        )
        {
            encoded += (char)c;
        }
        else
        {
            encoded += '%';

            encoded +=
                hex[(c >> 4) & 0x0F];

            encoded +=
                hex[c & 0x0F];
        }
    }

    return encoded;
}


// ============================================================
// LITTLE ENDIAN
// ============================================================

uint16_t readLE16(
    const uint8_t* data
)
{
    return
        ((uint16_t)data[0]) |
        ((uint16_t)data[1] << 8);
}


uint32_t readLE32(
    const uint8_t* data
)
{
    return
        ((uint32_t)data[0]) |
        ((uint32_t)data[1] << 8) |
        ((uint32_t)data[2] << 16) |
        ((uint32_t)data[3] << 24);
}


// ============================================================
// READ EXACT BYTES
// ============================================================

bool readExact(
    WiFiClient& client,
    uint8_t* buffer,
    size_t length,
    uint32_t timeoutMs = 10000
)
{
    size_t received = 0;

    unsigned long lastData =
        millis();

    while (
        received < length
    )
    {
        if (
            !client.connected() &&
            client.available() == 0
        )
        {
            return false;
        }

        int available =
            client.available();

        if (available > 0)
        {
            size_t amount =
                min(
                    (size_t)available,
                    length - received
                );

            int n =
                client.read(
                    buffer + received,
                    amount
                );

            if (n > 0)
            {
                received += n;

                lastData =
                    millis();
            }
        }
        else
        {
            if (
                millis() -
                lastData >
                timeoutMs
            )
            {
                Serial.println(
                    "ERROR: HTTP read timeout."
                );

                return false;
            }

            delay(1);
        }

        yield();
    }

    return true;
}


// ============================================================
// SKIP BYTES
// ============================================================

bool skipBytes(
    WiFiClient& client,
    uint32_t count
)
{
    uint8_t temp[256];

    while (count > 0)
    {
        size_t amount =
            min(
                count,
                (uint32_t)sizeof(temp)
            );

        if (
            !readExact(
                client,
                temp,
                amount,
                10000
            )
        )
        {
            return false;
        }

        count -= amount;
    }

    return true;
}


// ============================================================
// RESET RING BUFFER
// ============================================================

void resetRingBuffer()
{
    portENTER_CRITICAL(
        &ringMux
    );

    ringWritePos = 0;
    ringReadPos  = 0;
    ringCount    = 0;

    portEXIT_CRITICAL(
        &ringMux
    );

    producerFinished = false;
    producerFailed   = false;
    playbackFinished = false;
}


// ============================================================
// RING BUFFER AVAILABLE
// ============================================================

size_t ringAvailable()
{
    size_t count;

    portENTER_CRITICAL(
        &ringMux
    );

    count = ringCount;

    portEXIT_CRITICAL(
        &ringMux
    );

    return count;
}


// ============================================================
// RING BUFFER FREE SPACE
// ============================================================

size_t ringFreeSpace()
{
    size_t freeSpace;

    portENTER_CRITICAL(
        &ringMux
    );

    freeSpace =
        AUDIO_RING_SIZE -
        ringCount;

    portEXIT_CRITICAL(
        &ringMux
    );

    return freeSpace;
}


// ============================================================
// WRITE TO RING BUFFER
//
// Blocks only while the buffer is full.
// ============================================================

size_t ringWrite(
    const uint8_t* data,
    size_t length
)
{
    size_t totalWritten = 0;

    while (
        totalWritten < length
    )
    {
        size_t freeSpace =
            ringFreeSpace();

        if (freeSpace == 0)
        {
            delay(1);
            yield();
            continue;
        }

        size_t amount =
            min(
                freeSpace,
                length - totalWritten
            );

        // Don't cross end of ring in one copy.
        size_t untilEnd =
            AUDIO_RING_SIZE -
            ringWritePos;

        amount =
            min(
                amount,
                untilEnd
            );

        portENTER_CRITICAL(
            &ringMux
        );

        memcpy(
            audioRing +
            ringWritePos,
            data +
            totalWritten,
            amount
        );

        ringWritePos += amount;

        if (
            ringWritePos >=
            AUDIO_RING_SIZE
        )
        {
            ringWritePos = 0;
        }

        ringCount += amount;

        portEXIT_CRITICAL(
            &ringMux
        );

        totalWritten += amount;
    }

    return totalWritten;
}


// ============================================================
// READ FROM RING BUFFER
// ============================================================

size_t ringRead(
    uint8_t* output,
    size_t maxLength
)
{
    size_t available =
        ringAvailable();

    if (available == 0)
    {
        return 0;
    }

    size_t amount =
        min(
            available,
            maxLength
        );

    size_t untilEnd =
        AUDIO_RING_SIZE -
        ringReadPos;

    amount =
        min(
            amount,
            untilEnd
        );

    portENTER_CRITICAL(
        &ringMux
    );

    memcpy(
        output,
        audioRing +
        ringReadPos,
        amount
    );

    ringReadPos += amount;

    if (
        ringReadPos >=
        AUDIO_RING_SIZE
    )
    {
        ringReadPos = 0;
    }

    ringCount -= amount;

    portEXIT_CRITICAL(
        &ringMux
    );

    return amount;
}


// ============================================================
// I2S SETUP
// ============================================================

void setupI2S()
{
    Serial.println();
    Serial.println(
        "Initializing I2S..."
    );

    i2s_config_t config = {};

    config.mode =
        (i2s_mode_t)(
            I2S_MODE_MASTER |
            I2S_MODE_TX
        );

    config.sample_rate =
        SAMPLE_RATE;

    config.bits_per_sample =
        I2S_BITS_PER_SAMPLE_16BIT;

    config.channel_format =
        I2S_CHANNEL_FMT_ONLY_LEFT;

    config.communication_format =
        I2S_COMM_FORMAT_I2S;

    config.intr_alloc_flags =
        ESP_INTR_FLAG_LEVEL1;

    // More DMA buffers.
    config.dma_buf_count = 12;

    config.dma_buf_len = 512;

    config.use_apll = false;

    config.tx_desc_auto_clear = true;

    config.fixed_mclk = 0;


    i2s_pin_config_t pins = {};

    pins.bck_io_num =
        I2S_BCLK;

    pins.ws_io_num =
        I2S_LRC;

    pins.data_out_num =
        I2S_DOUT;

    pins.mck_io_num =
        I2S_PIN_NO_CHANGE;


    esp_err_t result;


    result =
        i2s_driver_install(
            I2S_PORT,
            &config,
            0,
            NULL
        );


    if (
        result != ESP_OK
    )
    {
        Serial.print(
            "I2S driver install failed: "
        );

        Serial.println(result);

        while (true)
        {
            delay(1000);
        }
    }


    result =
        i2s_set_pin(
            I2S_PORT,
            &pins
        );


    if (
        result != ESP_OK
    )
    {
        Serial.print(
            "I2S pin setup failed: "
        );

        Serial.println(result);

        while (true)
        {
            delay(1000);
        }
    }


    i2s_zero_dma_buffer(
        I2S_PORT
    );


    Serial.println(
        "I2S initialized successfully."
    );

    Serial.println();

    Serial.println(
        "Sample rate : 22050 Hz"
    );

    Serial.println(
        "Bit depth   : 16-bit"
    );

    Serial.println(
        "Channels    : MONO"
    );

    Serial.println(
        "BCLK        : GPIO32"
    );

    Serial.println(
        "LRC         : GPIO33"
    );

    Serial.println(
        "DIN         : GPIO14"
    );

    Serial.println(
        "MCLK        : unused"
    );

    Serial.println();
}


// ============================================================
// WIFI
// ============================================================

void connectWiFi()
{
    Serial.println(
        "Connecting to WiFi..."
    );

    WiFi.mode(
        WIFI_STA
    );

    // Critical for continuous audio.
    WiFi.setSleep(false);

    WiFi.begin(
        WIFI_SSID,
        WIFI_PASSWORD
    );


    int attempts = 0;


    while (
        WiFi.status() !=
        WL_CONNECTED
    )
    {
        delay(500);

        Serial.print(".");

        attempts++;

        if (
            attempts > 60
        )
        {
            Serial.println();

            Serial.println(
                "WiFi failed. Restarting..."
            );

            ESP.restart();
        }
    }


    Serial.println();

    Serial.println(
        "WiFi connected!"
    );


    Serial.print(
        "ESP32 IP: "
    );

    Serial.println(
        WiFi.localIP()
    );


    Serial.print(
        "Signal: "
    );

    Serial.print(
        WiFi.RSSI()
    );

    Serial.println(
        " dBm"
    );

    Serial.println();
}


// ============================================================
// FIND WAV DATA
// ============================================================

bool findWavData(
    WiFiClient& client
)
{
    uint8_t riffHeader[12];


    if (
        !readExact(
            client,
            riffHeader,
            12
        )
    )
    {
        return false;
    }


    // RIFF
    if (
        riffHeader[0] != 'R' ||
        riffHeader[1] != 'I' ||
        riffHeader[2] != 'F' ||
        riffHeader[3] != 'F'
    )
    {
        Serial.println(
            "ERROR: Not a RIFF file."
        );

        return false;
    }


    // WAVE
    if (
        riffHeader[8] != 'W' ||
        riffHeader[9] != 'A' ||
        riffHeader[10] != 'V' ||
        riffHeader[11] != 'E'
    )
    {
        Serial.println(
            "ERROR: Not a WAVE file."
        );

        return false;
    }


    bool foundFormat = false;


    uint16_t formatChannels = 0;

    uint32_t formatSampleRate = 0;

    uint16_t formatBits = 0;


    while (
        client.connected()
    )
    {
        uint8_t chunkHeader[8];


        if (
            !readExact(
                client,
                chunkHeader,
                8
            )
        )
        {
            return false;
        }


        uint32_t chunkSize =
            readLE32(
                &chunkHeader[4]
            );


        // ----------------------------------------------------
        // fmt
        // ----------------------------------------------------

        if (
            chunkHeader[0] == 'f' &&
            chunkHeader[1] == 'm' &&
            chunkHeader[2] == 't' &&
            chunkHeader[3] == ' '
        )
        {
            if (
                chunkSize < 16
            )
            {
                Serial.println(
                    "ERROR: Invalid fmt chunk."
                );

                return false;
            }


            uint8_t fmt[16];


            if (
                !readExact(
                    client,
                    fmt,
                    16
                )
            )
            {
                return false;
            }


            uint16_t audioFormat =
                readLE16(
                    &fmt[0]
                );


            formatChannels =
                readLE16(
                    &fmt[2]
                );


            formatSampleRate =
                readLE32(
                    &fmt[4]
                );


            formatBits =
                readLE16(
                    &fmt[14]
                );


            if (
                audioFormat != 1
            )
            {
                Serial.println(
                    "ERROR: WAV is not PCM."
                );

                return false;
            }


            if (
                chunkSize > 16
            )
            {
                if (
                    !skipBytes(
                        client,
                        chunkSize - 16
                    )
                )
                {
                    return false;
                }
            }


            if (
                chunkSize & 1
            )
            {
                if (
                    !skipBytes(
                        client,
                        1
                    )
                )
                {
                    return false;
                }
            }


            foundFormat = true;


            Serial.println(
                "WAV format:"
            );

            Serial.print(
                "Channels    : "
            );

            Serial.println(
                formatChannels
            );

            Serial.print(
                "Sample rate : "
            );

            Serial.println(
                formatSampleRate
            );

            Serial.print(
                "Bits        : "
            );

            Serial.println(
                formatBits
            );


            continue;
        }


        // ----------------------------------------------------
        // data
        // ----------------------------------------------------

        if (
            chunkHeader[0] == 'd' &&
            chunkHeader[1] == 'a' &&
            chunkHeader[2] == 't' &&
            chunkHeader[3] == 'a'
        )
        {
            if (!foundFormat)
            {
                Serial.println(
                    "ERROR: fmt chunk missing."
                );

                return false;
            }


            wavChannels =
                formatChannels;

            wavSampleRate =
                formatSampleRate;

            wavBits =
                formatBits;

            dataSize =
                chunkSize;


            if (
                wavChannels != 1
            )
            {
                Serial.println(
                    "ERROR: Piper WAV is not mono."
                );

                return false;
            }


            if (
                wavBits != 16
            )
            {
                Serial.println(
                    "ERROR: Piper WAV is not 16-bit."
                );

                return false;
            }


            if (
                wavSampleRate !=
                SAMPLE_RATE
            )
            {
                Serial.print(
                    "ERROR: Piper sample rate is "
                );

                Serial.print(
                    wavSampleRate
                );

                Serial.print(
                    " Hz. Expected "
                );

                Serial.print(
                    SAMPLE_RATE
                );

                Serial.println(
                    " Hz."
                );

                return false;
            }


            Serial.print(
                "PCM data size: "
            );

            Serial.print(
                dataSize
            );

            Serial.println(
                " bytes"
            );


            return true;
        }


        // ----------------------------------------------------
        // Unknown WAV chunk
        // ----------------------------------------------------

        if (
            !skipBytes(
                client,
                chunkSize
            )
        )
        {
            return false;
        }


        if (
            chunkSize & 1
        )
        {
            if (
                !skipBytes(
                    client,
                    1
                )
            )
            {
                return false;
            }
        }
    }


    return false;
}


// ============================================================
// HTTP PRODUCER
//
// This task continuously receives audio from Flask and puts
// PCM data into the ring buffer.
// ============================================================

struct ProducerParameters
{
    WiFiClient* client;
};


void audioProducerTask(
    void* parameter
)
{
    ProducerParameters* params =
        (ProducerParameters*)parameter;


    WiFiClient& client =
        *params->client;


    uint8_t networkBuffer[4096];


    uint32_t remaining =
        dataSize;


    Serial.println();

    Serial.println(
        "[AUDIO] Producer started."
    );


    while (
        remaining > 0
    )
    {
        size_t availableSpace =
            ringFreeSpace();


        if (
            availableSpace == 0
        )
        {
            // Buffer full.
            // Wait for playback to consume data.
            delay(2);

            continue;
        }


        int available =
            client.available();


        if (
            available <= 0
        )
        {
            if (
                !client.connected() &&
                client.available() == 0
            )
            {
                Serial.println(
                    "[AUDIO] HTTP connection closed early."
                );

                producerFailed = true;

                break;
            }


            delay(1);

            yield();

            continue;
        }


        size_t amount =
            min(
                (size_t)available,
                (size_t)sizeof(networkBuffer)
            );


        amount =
            min(
                amount,
                availableSpace
            );


        amount =
            min(
                amount,
                (size_t)remaining
            );


        int received =
            client.read(
                networkBuffer,
                amount
            );


        if (
            received > 0
        )
        {
            ringWrite(
                networkBuffer,
                received
            );


            remaining -=
                received;
        }


        yield();
    }


    if (
        remaining == 0
    )
    {
        Serial.println(
            "[AUDIO] Producer finished."
        );
    }
    else
    {
        Serial.println(
            "[AUDIO] Producer failed."
        );
    }


    producerFinished = true;


    vTaskDelete(NULL);
}


// ============================================================
// I2S CONSUMER
//
// This task reads PCM from the ring buffer and feeds I2S.
// ============================================================

void audioConsumerTask(
    void* parameter
)
{
    (void)parameter;


    uint8_t i2sBuffer[4096];


    Serial.println(
        "[AUDIO] Consumer started."
    );


    while (true)
    {
        size_t available =
            ringAvailable();


        if (
            available == 0
        )
        {
            if (
                producerFinished
            )
            {
                break;
            }


            // No data yet.
            delay(1);

            continue;
        }


        size_t amount =
            ringRead(
                i2sBuffer,
                sizeof(i2sBuffer)
            );


        if (
            amount == 0
        )
        {
            continue;
        }


        size_t written =
            0;


        esp_err_t result =
            i2s_write(
                I2S_PORT,
                i2sBuffer,
                amount,
                &written,
                portMAX_DELAY
            );


        if (
            result != ESP_OK
        )
        {
            Serial.print(
                "[AUDIO] I2S error: "
            );

            Serial.println(
                result
            );


            producerFailed = true;

            break;
        }


        yield();
    }


    // --------------------------------------------------------
    // Flush remaining DMA data.
    // --------------------------------------------------------

    uint8_t silence[512] = {0};

    size_t written = 0;


    for (
        int i = 0;
        i < 4;
        i++
    )
    {
        i2s_write(
            I2S_PORT,
            silence,
            sizeof(silence),
            &written,
            portMAX_DELAY
        );
    }


    delay(50);


    i2s_zero_dma_buffer(
        I2S_PORT
    );


    playbackFinished = true;


    Serial.println(
        "[AUDIO] Consumer finished."
    );


    vTaskDelete(NULL);
}


// ============================================================
// PLAY STREAMED AUDIO
// ============================================================

bool playStreamedAudio(
    WiFiClient& client
)
{
    Serial.println();

    Serial.println(
        "================================"
    );

    Serial.println(
        "PREPARING AI VOICE"
    );

    Serial.println(
        "================================"
    );


    // --------------------------------------------------------
    // Read WAV header.
    // --------------------------------------------------------

    if (
        !findWavData(client)
    )
    {
        Serial.println(
            "ERROR: Could not find WAV data."
        );

        return false;
    }


    if (
        dataSize == 0
    )
    {
        Serial.println(
            "ERROR: Empty audio."
        );

        return false;
    }


    float duration =
        (float)dataSize /
        (
            SAMPLE_RATE *
            2.0f
        );


    Serial.print(
        "Audio size: "
    );

    Serial.print(
        dataSize
    );

    Serial.println(
        " bytes"
    );


    Serial.print(
        "Duration: "
    );

    Serial.print(
        duration,
        2
    );

    Serial.println(
        " seconds"
    );


    // --------------------------------------------------------
    // Reset state.
    // --------------------------------------------------------

    resetRingBuffer();


    // --------------------------------------------------------
    // Create producer.
    // --------------------------------------------------------

    ProducerParameters params;

    params.client =
        &client;


    BaseType_t result =
        xTaskCreatePinnedToCore(
            audioProducerTask,
            "AudioProducer",
            8192,
            &params,
            2,
            nullptr,
            0
        );


    if (
        result != pdPASS
    )
    {
        Serial.println(
            "ERROR: Could not create producer task."
        );

        return false;
    }


    // --------------------------------------------------------
    // PRE-BUFFER
    //
    // Wait until at least ~300 ms of audio is available.
    //
    // 22050 samples/sec * 2 bytes =
    // 44100 bytes/sec
    //
    // 300 ms ≈ 13230 bytes.
    // --------------------------------------------------------

    const size_t PREBUFFER =
        16384;


    Serial.println();

    Serial.println(
        "[AUDIO] Pre-buffering..."
    );


    unsigned long prebufferStart =
        millis();


    while (
        ringAvailable() <
        PREBUFFER
    )
    {
        if (
            producerFailed
        )
        {
            Serial.println(
                "ERROR: Producer failed."
            );

            return false;
        }


        if (
            producerFinished
        )
        {
            break;
        }


        // Don't wait forever.
        if (
            millis() -
            prebufferStart >
            15000
        )
        {
            Serial.println(
                "ERROR: Pre-buffer timeout."
            );

            producerFailed = true;

            return false;
        }


        delay(2);

        yield();
    }


    Serial.print(
        "[AUDIO] Buffered: "
    );

    Serial.print(
        ringAvailable()
    );

    Serial.println(
        " bytes"
    );


    Serial.println();

    Serial.println(
        "================================"
    );

    Serial.println(
        "PLAYING AI VOICE"
    );

    Serial.println(
        "================================"
    );


    // --------------------------------------------------------
    // Start consumer.
    // --------------------------------------------------------

    result =
        xTaskCreatePinnedToCore(
            audioConsumerTask,
            "AudioConsumer",
            8192,
            nullptr,
            3,
            &audioTaskHandle,
            1
        );


    if (
        result != pdPASS
    )
    {
        Serial.println(
            "ERROR: Could not create audio task."
        );

        return false;
    }


    // --------------------------------------------------------
    // Wait for playback to finish.
    // --------------------------------------------------------

    while (
        !playbackFinished
    )
    {
        delay(10);

        yield();
    }


    Serial.println();

    Serial.println(
        "Voice finished."
    );

    Serial.println();


    return !producerFailed;
}


// ============================================================
// SPEAK
// ============================================================

void speak(
    const String& text
)
{
    if (
        text.length() == 0
    )
    {
        return;
    }


    if (
        WiFi.status() !=
        WL_CONNECTED
    )
    {
        Serial.println(
            "WiFi disconnected."
        );

        connectWiFi();
    }


    String encoded =
        urlEncode(text);


    String url =
        "http://" +
        String(SERVER_IP) +
        ":" +
        String(SERVER_PORT) +
        "/tts?text=" +
        encoded;


    Serial.println();

    Serial.println(
        "================================"
    );

    Serial.println(
        "TTS REQUEST"
    );

    Serial.println(
        "================================"
    );


    Serial.print(
        "Text: "
    );

    Serial.println(
        text
    );


    Serial.print(
        "URL: "
    );

    Serial.println(
        url
    );


    HTTPClient http;


    http.setConnectTimeout(
        10000
    );

    http.setTimeout(
        30000
    );


    Serial.println(
        "Connecting to TTS server..."
    );


    if (
        !http.begin(url)
    )
    {
        Serial.println(
            "ERROR: HTTP begin failed."
        );

        return;
    }


    int httpCode =
        http.GET();


    Serial.print(
        "HTTP response: "
    );

    Serial.println(
        httpCode
    );


    if (
        httpCode !=
        HTTP_CODE_OK
    )
    {
        Serial.print(
            "HTTP error: "
        );

        Serial.println(
            http.errorToString(
                httpCode
            )
        );

        http.end();

        return;
    }


    int contentLength =
        http.getSize();


    Serial.print(
        "Content-Length: "
    );

    Serial.println(
        contentLength
    );


    WiFiClient* stream =
        http.getStreamPtr();


    if (
        stream == nullptr
    )
    {
        Serial.println(
            "ERROR: No HTTP stream."
        );

        http.end();

        return;
    }


    // --------------------------------------------------------
    // HTTP WAV -> Ring Buffer -> I2S
    // --------------------------------------------------------

    bool success =
        playStreamedAudio(
            *stream
        );


    if (
        success
    )
    {
        Serial.println(
            "[TTS] Playback successful."
        );
    }
    else
    {
        Serial.println(
            "[TTS] Playback failed."
        );
    }


    http.end();
}


// ============================================================
// SERIAL INPUT
// ============================================================

String serialText = "";


void processSerial()
{
    while (
        Serial.available()
    )
    {
        char c =
            Serial.read();


        if (
            c == '\n' ||
            c == '\r'
        )
        {
            if (
                serialText.length() > 0
            )
            {
                String command =
                    serialText;

                serialText = "";


                speak(command);
            }
        }
        else
        {
            if (
                serialText.length() <
                1000
            )
            {
                serialText += c;
            }
        }
    }
}


// ============================================================
// MEMORY
// ============================================================

void allocateAudioBuffer()
{
    Serial.println(
        "Allocating ring buffer..."
    );


    audioRing =
        (uint8_t*)malloc(
            AUDIO_RING_SIZE
        );


    if (
        audioRing == nullptr
    )
    {
        Serial.println(
            "ERROR: Could not allocate ring buffer!"
        );


        Serial.print(
            "Free heap: "
        );

        Serial.println(
            ESP.getFreeHeap()
        );


        while (true)
        {
            delay(1000);
        }
    }


    memset(
        audioRing,
        0,
        AUDIO_RING_SIZE
    );


    Serial.print(
        "Ring buffer: "
    );

    Serial.print(
        AUDIO_RING_SIZE / 1024
    );

    Serial.println(
        " KB"
    );


    Serial.print(
        "Free heap: "
    );

    Serial.println(
        ESP.getFreeHeap()
    );


    Serial.println();
}


// ============================================================
// SETUP
// ============================================================

void setup()
{
    Serial.begin(
        115200
    );


    delay(1000);


    Serial.println();
    Serial.println();


    Serial.println(
        "=========================================="
    );

    Serial.println(
        "       AI SENTINEL VOICE SYSTEM"
    );

    Serial.println(
        "=========================================="
    );


    Serial.println();

    Serial.println(
        "ESP32 DevKit V1"
    );

    Serial.println(
        "MAX98357"
    );

    Serial.println(
        "Piper TTS"
    );

    Serial.println(
        "HTTP WAV"
    );

    Serial.println(
        "RING BUFFER AUDIO"
    );


    Serial.println();


    // Allocate RAM.
    allocateAudioBuffer();


    // WiFi.
    connectWiFi();


    // I2S.
    setupI2S();


    Serial.println(
        "=========================================="
    );

    Serial.println(
        "SYSTEM READY"
    );

    Serial.println(
        "=========================================="
    );


    Serial.println();


    Serial.print(
        "ESP32 IP: "
    );

    Serial.println(
        WiFi.localIP()
    );


    Serial.print(
        "TTS Server: http://"
    );

    Serial.print(
        SERVER_IP
    );

    Serial.print(
        ":"
    );

    Serial.println(
        SERVER_PORT
    );


    Serial.println();


    Serial.print(
        "Free heap: "
    );

    Serial.println(
        ESP.getFreeHeap()
    );


    Serial.println();


    Serial.println(
        "Type text in Serial Monitor"
    );

    Serial.println(
        "and press ENTER."
    );


    Serial.println();
}


// ============================================================
// LOOP
// ============================================================

void loop()
{
    processSerial();

    delay(1);
}