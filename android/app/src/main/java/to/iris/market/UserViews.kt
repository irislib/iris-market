package to.iris.market

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

val PublicPerson.displayName: String
    get() = name.trim().takeUnless { it.isEmpty() || it == "Unnamed user" } ?: NativeProfileNames.name(author)

@Composable fun UserAvatar(person: PublicPerson, size: Dp = 40.dp) {
    val edge = if (size <= 48.dp) 128 else 192
    val url = person.pictureUrl
    val cached = url?.let { MarketPhotoCache.peek(it, edge) }
    val photo by produceState<android.graphics.Bitmap?>(cached, url, edge) {
        value = cached
        if (url != null && value == null) value = loadPhoto(url, edge)
    }
    val picture = remember(person.author) { NativeDefaultPicture.of(person.author) }
    val fallbackColor = remember(picture) { Color.hsl(picture.hue.toFloat(), .65f, .55f) }
    val current = photo
    Box(Modifier.size(size).clip(CircleShape).background(Mint)) {
        if (current != null) Image(remember(current) { current.asImageBitmap() }, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else Box(Modifier.fillMaxSize().drawWithCache {
            val cell = this.size.width / 8f
            // One shape, so no thin lines show between neighbours.
            val shape = Path().apply { for ((x, y) in picture.cells) addRect(Rect(Offset((x + 1.5f) * cell, (y + 1.5f) * cell), Size(cell, cell))) }
            onDrawBehind { drawPath(shape, fallbackColor) }
        })
    }
}

@Composable fun UserName(person: PublicPerson, style: TextStyle = MaterialTheme.typography.bodyMedium) {
    Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(5.dp)) {
        Text(person.displayName,Modifier.weight(1f,false),style=style,fontWeight=FontWeight.Medium,maxLines=1,overflow=TextOverflow.Ellipsis)
        ConnectionBadge(person.connection)
    }
}

@Composable fun UserRow(person: PublicPerson, subtitle: String? = null, size: Dp=40.dp) {
    Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
        UserAvatar(person,size)
        Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(4.dp)) {
            UserName(person)
            if(!subtitle.isNullOrBlank()) Text(subtitle,color=Muted,style=MaterialTheme.typography.bodySmall,maxLines=2,overflow=TextOverflow.Ellipsis)
        }
    }
}
